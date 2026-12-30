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
import { stripSwiftTypePreservingDecoration } from './interpret.js';
import { SWIFT_TYPE_IDENT } from './identifiers.js';
import {
  swiftArraySpelling,
  swiftElementProjection,
  swiftSequenceElement,
} from './array-spelling.js';
import { tupleParts, unparenthesize } from './tuple-type.js';
import {
  swiftDictionaryEntry,
  swiftElementClosureCallee,
  swiftInitializerType,
} from './binding-initializer.js';
import { findEnclosingTypeDeclaration } from './receiver-binding.js';

/** The written type of a parameter or annotated local visible from the binder. */
export type WrittenTypeLookup = (name: string) => string | undefined;

const OPTIONAL_ELEMENT_MEMBERS = new Set(['first', 'last']);
/** A name, qualified name or array sugar, optionally optional: what a binding can carry. */
const PLAIN_TYPE = new RegExp(
  String.raw`^${SWIFT_TYPE_IDENT}(?:\.${SWIFT_TYPE_IDENT})*[?!]?$`,
  'u',
);

/** The lexical nominal path, including a qualified extension such as Outer.Inner. */
function nominalPath(owner: SyntaxNode): string {
  const names: string[] = [];
  for (let type: SyntaxNode | null = owner; type; type = findEnclosingTypeDeclaration(type)) {
    const name = type.childForFieldName('name')?.text;
    if (!name) return '';
    names.unshift(name);
  }
  return names.join('.');
}

function optionalMemberVisible(decl: SyntaxNode, site: SyntaxNode): boolean {
  for (let parent = decl.parent; parent; parent = parent.parent) {
    if (
      (parent.type === 'function_declaration' ||
        parent.type === 'init_declaration' ||
        parent.type === 'statements') &&
      !contains(parent, site)
    )
      return false;
  }
  const owner = findEnclosingTypeDeclaration(decl);
  if (!owner || contains(owner, site)) return true;
  const path = nominalPath(owner);
  for (
    let type = findEnclosingTypeDeclaration(site);
    type;
    type = findEnclosingTypeDeclaration(type)
  ) {
    const enclosing = nominalPath(type);
    if (path && (enclosing === path || enclosing.startsWith(path + '.'))) return true;
    // A superclass or protocol can supply its nested name to a conforming type.
    // Leave inherited lookup unresolved when these syntax facts cannot prove its absence.
    const kind = owner.childForFieldName('declaration_kind')?.type;
    if (
      kind !== 'struct' &&
      kind !== 'enum' &&
      kind !== 'actor' &&
      (type.namedChildren.some((child) => child.type === 'inheritance_specifier') ||
        type.childForFieldName('declaration_kind')?.type === 'extension')
    )
      return true;
  }
  return false;
}

/** Verify the standard type name or module qualifier at the pattern's lexical site. */
function isStandardOptionalName(name: string, root: SyntaxNode, site: SyntaxNode): boolean {
  if (name !== 'Optional' && name !== 'Swift.Optional') return false;
  // A local nominal or alias can hide either the type name or the module qualifier.
  const first = name.split('.')[0];
  return !root
    .descendantsOfType([
      'class_declaration',
      'protocol_declaration',
      'typealias_declaration',
      'type_parameter',
    ])
    .some(
      (decl) =>
        (decl.childForFieldName('name') ?? decl.firstNamedChild)?.text === first &&
        optionalMemberVisible(decl, site),
    );
}

function unwrapOptional(type: string, root: SyntaxNode, site: SyntaxNode): string {
  const shorthand = stripSwiftTypePreservingDecoration(type);
  if (shorthand !== undefined) return shorthand;
  const written = type.trim();
  const open = written.indexOf('<');
  const name = written.slice(0, open).trim();
  if (open < 0 || !written.endsWith('>') || !isStandardOptionalName(name, root, site)) return type;
  return written.slice(open + 1, -1).trim();
}

function elementOf(type: string | undefined): string | undefined {
  const array = type && swiftArraySpelling(type);
  if (!array || array.requiresUnwrap) return undefined;
  // Only workspace lookup can distinguish a user-defined Array from the
  // standard collection. Keep its Element projection until that pass.
  return array.arrayHead ? `${array.container}.Element` : array.element;
}

function contains(node: SyntaxNode, inner: SyntaxNode): boolean {
  return node.startIndex <= inner.startIndex && inner.endIndex <= node.endIndex;
}

/** A written qualifier can name a nominal owner, including a qualified extension.
 * Any remaining lexical scope must enclose the use of the enum. */
function reachableFrom(declaration: SyntaxNode, site: SyntaxNode, qualifier: string): boolean {
  for (let parent = declaration.parent; parent; parent = parent.parent) {
    if (parent.type === 'class_declaration' && qualifier) {
      const owner = parent.childForFieldName('name')?.text;
      if (!owner || !`.${qualifier}`.endsWith(`.${owner}`)) return false;
      qualifier = qualifier.slice(0, -(owner.length + 1));
    } else if (
      (parent.type === 'class_declaration' || parent.type === 'statements') &&
      !contains(parent, site)
    ) {
      return false;
    }
  }
  return qualifier === '';
}

/** The one enum the written type `enumType` names where `site` reads it: it must match a
 * single enum declaration in the file, by name and by any written qualifier, and an
 * unqualified name must be reachable from `site`. Several enums of that name, or none,
 * name no enum. */
function enumDeclared(
  root: SyntaxNode,
  enumType: string,
  site: SyntaxNode,
): SyntaxNode | undefined {
  const written = unwrapOptional(enumType, root, site).split('.');
  const name = written.at(-1);
  const qualifier = written.slice(0, -1).join('.');
  const matches = root
    .descendantsOfType('class_declaration')
    .filter(
      (declaration) =>
        declaration.childForFieldName('declaration_kind')?.type === 'enum' &&
        declaration.childForFieldName('name')?.text === name &&
        reachableFrom(declaration, site, qualifier),
    );
  return matches.length === 1 ? matches[0] : undefined;
}

/** The associated value types of `case caseName(...)` in the enum `enumType` names. Only
 * the entries of that enum's own body are read, never a nested enum's. */
function enumPayload(
  root: SyntaxNode,
  enumType: string,
  caseName: string,
  site: SyntaxNode,
): string[] | undefined {
  const entries = enumDeclared(root, enumType, site)
    ?.childForFieldName('body')
    ?.namedChildren.filter((child) => child.type === 'enum_entry');
  for (const entry of entries ?? []) {
    const names = entry.childrenForFieldName('name');
    const index = names.findIndex((name) => name.text === caseName);
    if (index < 0) continue;
    // A single enum_entry can contain several distinct cases and payloads.
    const start = names[index].endIndex;
    const end = names[index + 1]?.startIndex ?? entry.endIndex;
    const payload = entry
      .childrenForFieldName('data_contents')
      .find((node) => start <= node.startIndex && node.endIndex <= end);
    return payload?.namedChildren.filter((c) => c.type !== 'simple_identifier').map((c) => c.text);
  }
  return undefined;
}

function casePayload(
  root: SyntaxNode,
  caseName: string,
  subject: string | undefined,
  qualifier: string | undefined,
  site: SyntaxNode,
): string[] | undefined {
  const enumType = qualifier ?? subject;
  if (enumType === undefined) return undefined;
  if (caseName === 'some') {
    // In Optional.some the generic argument comes from the subject. A specialization
    // supplies its own written argument. User-declared enums use their own case below.
    const source = qualifier && isStandardOptionalName(qualifier, root, site) ? subject : enumType;
    if (source !== undefined) {
      const payload = unwrapOptional(source, root, site);
      if (payload !== source) return [payload];
    }
  }
  return enumPayload(root, enumType, caseName, site);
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
  const payload = casePayload(
    root,
    name.text,
    type,
    qualified ? parts[0].text : undefined,
    identifier,
  );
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
  if (index < 0 || components?.length !== parts.length) return undefined;
  return projectPattern(root, parts[index], identifier, components?.[index]);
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
    return pattern.text.endsWith('?') ? unwrapOptional(type, root, identifier) : type;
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

/** Read exactly one layer for `xs?.member` or `xs!.member`. Direct access and
 * iteration still require a usable collection, and the element can itself be optional. */
function collectionReceiver(expr: SyntaxNode, lookup: WrittenTypeLookup): string | undefined {
  const target = expr.childForFieldName('target');
  const forced = target?.childForFieldName('operation')?.type === 'bang';
  const name = forced ? target?.childForFieldName('target') : target;
  if (name?.type === 'array_literal' && !forced) return swiftInitializerType(name)?.text;
  if (name?.type !== 'simple_identifier') return undefined;
  const type = lookup(name.text);
  if (!type || (!forced && !expr.children.some((child) => child.type === '?'))) return type;
  const wrapped = unwrapOptional(type, rootOf(expr), expr);
  return wrapped === type ? undefined : wrapped;
}

/** `name`, `name.first` and `name.last` where `name` has a written type. */
function expressionType(expr: SyntaxNode, lookup: WrittenTypeLookup): string | undefined {
  if (expr.type === 'simple_identifier') return lookup(expr.text);
  if (expr.type === 'array_literal') return swiftInitializerType(expr)?.text;
  if (expr.type !== 'navigation_expression') return undefined;
  const member = expr.childForFieldName('suffix')?.childForFieldName('suffix')?.text;
  if (!OPTIONAL_ELEMENT_MEMBERS.has(member ?? '')) return undefined;
  const element = elementOf(collectionReceiver(expr, lookup));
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
  const annotation = owner.namedChildren.find((c) => c.type === 'type_annotation')?.firstNamedChild;
  const element = annotation?.text ?? iterationType(collection, lookup);
  return projectPattern(root, item, identifier, element);
}

function iterationType(collection: SyntaxNode, lookup: WrittenTypeLookup): string | undefined {
  if (collection.type !== 'call_expression') {
    const type = expressionType(collection, lookup);
    if (type && swiftSequenceElement(type)) return `${type}.Element`;
    const element = elementOf(type);
    if (element || !type?.includes(':') || collection.type !== 'simple_identifier') return element;
    return swiftDictionaryEntry(swiftInitializerType(collection)?.syntax);
  }
  const callee = collection.firstNamedChild;
  if (
    callee?.type !== 'navigation_expression' ||
    callee.childForFieldName('suffix')?.childForFieldName('suffix')?.text !== 'enumerated' ||
    collection.lastNamedChild?.text !== '()'
  )
    return undefined;
  const element = elementOf(collectionReceiver(callee, lookup));
  return element ? `(Int, ${element})` : undefined;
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
    return type === undefined ? undefined : unwrapOptional(type, root, identifier);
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
    casePayload(
      root,
      name.text,
      valueType,
      name.previousNamedSibling?.type === 'user_type' ? name.previousNamedSibling.text : undefined,
      identifier,
    ),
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
  const callee = swiftElementClosureCallee(owner);
  if (!callee) return;
  const type = collectionReceiver(callee, lookup);
  const method = callee.childForFieldName('suffix')?.childForFieldName('suffix')?.text;
  // Another file may declare a more specific forEach overload. Defer this
  // input projection until the workspace can see the visible extensions.
  if (method === 'forEach' && type && elementOf(type)) return `${type}.forEach`;
  return elementOf(type);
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
    case 'lambda_literal': {
      const capture = identifier.parent;
      if (capture?.type === 'capture_list_item')
        return valueTypeOf(capture.childForFieldName('value'), lookup);
      return closureType(owner, lookup);
    }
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
  if (!type) return undefined;
  if (PLAIN_TYPE.test(type) || swiftArraySpelling(type)) return type;
  if (owner.type === 'for_statement' && (tupleParts(type)?.length ?? 0) > 1) return type;
  if (swiftElementProjection(type)) return type;
  return undefined;
}
