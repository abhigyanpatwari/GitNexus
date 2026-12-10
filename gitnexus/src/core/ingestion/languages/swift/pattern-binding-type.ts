/**
 * The type a pattern variable gets from what it is matched against.
 *
 * A pattern variable that reuses a collection parameter's name (`for items in
 * guests`, `if let items = other.first`, `case .some(let items)`) is typed by
 * its own source expression, never by the parameter it shadows. Every form
 * read here is answered from the written types the caller can look up; any
 * form not understood answers `undefined`, and the caller binds the name as
 * unknown.
 */
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { stripSwiftTypePreservingDecoration, swiftElementType } from './interpret.js';

/** The written type of a parameter or annotated local visible from the binder. */
export type WrittenTypeLookup = (name: string) => string | undefined;

/** Closures whose single parameter is one element of the collection they are called on. */
const ELEMENT_CLOSURES = new Set([
  'map',
  'forEach',
  'filter',
  'compactMap',
  'flatMap',
  'allSatisfy',
]);
const OPTIONAL_ELEMENT_MEMBERS = new Set(['first', 'last']);
/** A name, qualified name or array sugar, optionally optional: what a binding can carry. */
const PLAIN_TYPE = /^[[\]\w.]+[?!]?$/;
const LABEL = /^\w+\s*:\s*/;

function unwrapOptional(type: string): string {
  return stripSwiftTypePreservingDecoration(type) ?? type;
}

function elementOf(type: string | undefined): string | undefined {
  return type === undefined ? undefined : swiftElementType(type, { kind: 'index' });
}

function contains(node: SyntaxNode, inner: SyntaxNode): boolean {
  return node.startIndex <= inner.startIndex && inner.endIndex <= node.endIndex;
}

/** The comma-separated parts of a parenthesised type, or undefined when it is not one. */
function tupleParts(type: string): string[] | undefined {
  const text = type.trim();
  if (!text.startsWith('(') || !text.endsWith(')')) return undefined;
  const parts: string[] = [];
  let depth = 0;
  let start = 1;
  for (const [i, ch] of text.split('').entries()) {
    if (ch === '(' || ch === '[' || ch === '<') depth++;
    else if (ch === ')' || ch === ']' || (ch === '>' && text[i - 1] !== '-')) depth--;
    if (depth === 0 && i < text.length - 1) return undefined; // `(A) -> (B)` is no tuple
    if (depth === 1 && ch === ',') {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start, -1));
  return parts.map((part) => part.trim().replace(LABEL, ''));
}

/** `([User])` is `[User]`; a real tuple or anything else is kept as written. */
function unparenthesize(type: string): string {
  const parts = tupleParts(type);
  return parts?.length === 1 ? unparenthesize(parts[0]) : type.trim();
}

function enumPayload(root: SyntaxNode, enumType: string, caseName: string): string[] | undefined {
  const qualified = unwrapOptional(enumType);
  const name = qualified.slice(qualified.lastIndexOf('.') + 1);
  for (const declaration of root.descendantsOfType('class_declaration')) {
    if (declaration.childForFieldName('name')?.text !== name) continue;
    for (const entry of declaration.descendantsOfType('enum_entry')) {
      if (entry.childForFieldName('name')?.text !== caseName) continue;
      const payload = entry.childForFieldName('data_contents');
      return payload?.namedChildren
        .filter((c) => c.type !== 'simple_identifier')
        .map((c) => c.text);
    }
  }
  return undefined;
}

function casePayload(
  root: SyntaxNode,
  caseName: string,
  enumType: string | undefined,
  qualified: boolean,
): string[] | undefined {
  if (enumType === undefined) return undefined;
  if (caseName === 'some') return qualified ? undefined : [unwrapOptional(enumType)];
  return enumPayload(root, enumType, caseName);
}

function patternParts(pattern: SyntaxNode): SyntaxNode[] {
  return pattern.namedChildren.filter((child) => child.type !== 'value_binding_pattern');
}

function projectPayload(
  root: SyntaxNode,
  subs: SyntaxNode[],
  identifier: SyntaxNode,
  payload: string[] | undefined,
): string | undefined {
  const index = subs.findIndex((sub) => contains(sub, identifier));
  if (index < 0 || payload?.length !== subs.length) return undefined;
  return projectPattern(root, subs[index], identifier, payload[index]);
}

function projectCase(
  root: SyntaxNode,
  parts: SyntaxNode[],
  identifier: SyntaxNode,
  type: string | undefined,
): string | undefined {
  const qualified = parts[0].type === 'user_type';
  const name = parts[qualified ? 1 : 0];
  if (name?.type !== 'simple_identifier') return undefined;
  const enumType = qualified ? parts[0].text : type;
  const payload = casePayload(root, name.text, enumType, qualified);
  return projectPayload(root, parts.slice(qualified ? 2 : 1), identifier, payload);
}

function projectTuple(
  root: SyntaxNode,
  parts: SyntaxNode[],
  identifier: SyntaxNode,
  type: string | undefined,
): string | undefined {
  if (parts.length === 1) return projectPattern(root, parts[0], identifier, type);
  const components = type === undefined ? undefined : tupleParts(type);
  const index = parts.findIndex((part) => contains(part, identifier));
  if (index < 0 || components === undefined || components.length !== parts.length) return undefined;
  return projectPattern(root, parts[index], identifier, components[index]);
}

/** The type `identifier` gets when `pattern` is matched against a value of `type`. */
function projectPattern(
  root: SyntaxNode,
  pattern: SyntaxNode,
  identifier: SyntaxNode,
  type: string | undefined,
): string | undefined {
  const parts = patternParts(pattern);
  const first = parts[0];
  if (first === undefined) return undefined;
  if (parts.length === 1 && first.type === 'simple_identifier') {
    if (first.id !== identifier.id || type === undefined) return undefined;
    return pattern.text.endsWith('?') ? unwrapOptional(type) : type;
  }
  if (first.type === 'simple_identifier' || first.type === 'user_type') {
    return projectCase(root, parts, identifier, type);
  }
  if (parts.every((part) => part.type === 'pattern')) {
    return projectTuple(root, parts, identifier, type);
  }
  // `let x as T`: the cast names the type.
  if (parts.length === 2 && first.type === 'pattern') {
    return projectPattern(root, first, identifier, parts[1].text);
  }
  return undefined;
}

/** `name`, `name.first` and `name.last` where `name` has a written type. */
function expressionType(expr: SyntaxNode, lookup: WrittenTypeLookup): string | undefined {
  if (expr.type === 'simple_identifier') return lookup(expr.text);
  if (expr.type !== 'navigation_expression') return undefined;
  const target = expr.childForFieldName('target');
  const member = expr.childForFieldName('suffix')?.childForFieldName('suffix')?.text;
  if (target?.type !== 'simple_identifier' || !OPTIONAL_ELEMENT_MEMBERS.has(member ?? '')) {
    return undefined;
  }
  const element = elementOf(lookup(target.text));
  return element === undefined ? undefined : `${element}?`;
}

/** The outermost pattern node that holds `identifier` and satisfies `isRoot`. */
function topPattern(
  identifier: SyntaxNode,
  isRoot: (parent: SyntaxNode) => boolean,
): SyntaxNode | undefined {
  let node: SyntaxNode | null = identifier.parent;
  while (node?.parent && !isRoot(node.parent)) node = node.parent;
  return node?.parent && node.type === 'pattern' ? node : undefined;
}

function forType(
  root: SyntaxNode,
  owner: SyntaxNode,
  identifier: SyntaxNode,
  lookup: WrittenTypeLookup,
): string | undefined {
  const item = owner.childForFieldName('item');
  const collection = owner.childForFieldName('collection');
  if (!item || !collection) return undefined;
  return projectPattern(root, item, identifier, elementOf(expressionType(collection, lookup)));
}

/** `if let x = e`, `guard let x = e`, `while let x = e` and `if case <pattern> = e`. */
function conditionType(
  root: SyntaxNode,
  owner: SyntaxNode,
  identifier: SyntaxNode,
  lookup: WrittenTypeLookup,
): string | undefined {
  if (identifier.parent?.id === owner.id) {
    const value = identifier.nextNamedSibling;
    const type = value ? expressionType(value, lookup) : undefined;
    return type === undefined ? undefined : unwrapOptional(type);
  }
  const pattern = topPattern(identifier, (parent) => parent.id === owner.id);
  if (!pattern) return undefined;
  const value = pattern.nextNamedSibling;
  const valueType = value ? expressionType(value, lookup) : undefined;
  const name = pattern.previousNamedSibling;
  if (name?.type !== 'simple_identifier') {
    return projectPattern(root, pattern, identifier, valueType);
  }
  return projectPayload(
    root,
    [pattern],
    identifier,
    casePayload(root, name.text, valueType, false),
  );
}

function switchType(
  root: SyntaxNode,
  owner: SyntaxNode,
  identifier: SyntaxNode,
  lookup: WrittenTypeLookup,
): string | undefined {
  const pattern = topPattern(identifier, (parent) => parent.type === 'switch_pattern');
  const subject = owner.parent?.childForFieldName('expr');
  if (!pattern) return undefined;
  return projectPattern(
    root,
    pattern,
    identifier,
    subject ? expressionType(subject, lookup) : undefined,
  );
}

function valueTypeOf(value: SyntaxNode | null, lookup: WrittenTypeLookup): string | undefined {
  return value ? expressionType(value, lookup) : undefined;
}

/** `let (a, b) = pair` and `let (a, b): (A, B) = ...`; a bare name with an annotation reads it. */
function declarationType(
  root: SyntaxNode,
  owner: SyntaxNode,
  identifier: SyntaxNode,
  lookup: WrittenTypeLookup,
): string | undefined {
  const name = owner.childForFieldName('name');
  const written = owner.namedChildren.find((child) => child.type === 'type_annotation');
  const value = owner.childForFieldName('value');
  if (!name) return undefined;
  const annotation = written?.firstNamedChild?.text;
  const type = annotation === undefined ? valueTypeOf(value, lookup) : unparenthesize(annotation);
  return projectPattern(root, name, identifier, type);
}

/** An unannotated closure parameter of `xs.map { x in ... }` is one element of `xs`. */
function closureType(owner: SyntaxNode, lookup: WrittenTypeLookup): string | undefined {
  const parameters = owner.childForFieldName('type')?.descendantsOfType('lambda_parameter');
  const call = owner.parent?.type === 'call_suffix' ? owner.parent.parent : undefined;
  const callee = call?.firstNamedChild;
  if (parameters?.length !== 1 || callee?.type !== 'navigation_expression') return undefined;
  const target = callee.childForFieldName('target');
  const method = callee.childForFieldName('suffix')?.childForFieldName('suffix')?.text;
  if (target?.type !== 'simple_identifier' || !ELEMENT_CLOSURES.has(method ?? '')) return undefined;
  return elementOf(lookup(target.text));
}

function rootOf(node: SyntaxNode): SyntaxNode {
  let root = node;
  while (root.parent) root = root.parent;
  return root;
}

function sourceType(
  owner: SyntaxNode,
  identifier: SyntaxNode,
  lookup: WrittenTypeLookup,
): string | undefined {
  const root = rootOf(owner);
  switch (owner.type) {
    case 'for_statement':
      return forType(root, owner, identifier, lookup);
    case 'if_statement':
    case 'guard_statement':
    case 'while_statement':
      return conditionType(root, owner, identifier, lookup);
    case 'switch_entry':
      return switchType(root, owner, identifier, lookup);
    case 'catch_block': {
      const pattern = owner.childForFieldName('error');
      return pattern ? projectPattern(root, pattern, identifier, undefined) : undefined;
    }
    case 'property_declaration':
      return declarationType(root, owner, identifier, lookup);
    case 'lambda_literal':
      return closureType(owner, lookup);
    default:
      return undefined;
  }
}

/**
 * The type of `identifier` as bound by `owner`, read from the expression the
 * binder matches. `undefined` when it cannot be read or is not a plain type.
 */
export function derivedPatternType(
  owner: SyntaxNode,
  identifier: SyntaxNode,
  lookup: WrittenTypeLookup,
): string | undefined {
  const type = sourceType(owner, identifier, lookup);
  return type !== undefined && PLAIN_TYPE.test(type) ? type : undefined;
}
