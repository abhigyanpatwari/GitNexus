import type Parser from 'tree-sitter';
import { JS_CLASS_FIELD_DEFINITION_TYPES, staticGetterEnd } from '../javascript/class-elements.js';
import type { Change } from './syntax-recovery.js';

const lineBreak = /[\n\r\u2028\u2029]/u;
export const isField = (node: Parser.SyntaxNode) =>
  node.type === 'public_field_definition' || JS_CLASS_FIELD_DEFINITION_TYPES.has(node.type);

function fieldEnd(node: Parser.SyntaxNode): number | undefined {
  if (isField(node) && !node.childForFieldName('value')) return node.endIndex;
  if (node.type === 'property_identifier' || node.type === 'private_property_identifier')
    return node.endIndex;
}

// The JavaScript grammar sometimes folds both words and trailing
// whitespace into a single token, hiding static ownership from queries.
function staticGetterBoundary(
  field: Parser.SyntaxNode,
  next: Parser.SyntaxNode,
  end: number,
  source: string,
  changes: Change[],
) {
  const at = field.startIndex + 'static'.length;
  if (lineBreak.test(source.slice(at, end)))
    changes.push({ at, end: end - 'get'.length, token: ' ' });
  if (!lineBreak.test(source.slice(end, next.startIndex))) return;
  if (source[next.startIndex] === '*') return end;
  if (end < field.endIndex) changes.push({ at: end, end: field.endIndex, token: ' ' });
  joinModifier(field, next, changes);
}

/** A line break after async forbids an async generator or computed method.
 * Getters and setters can take computed names across lines, but never a star. */
function modifierBoundary(parts: readonly Parser.SyntaxNode[], source: string, changes: Change[]) {
  const i = parts[0]?.type === 'static' ? 1 : 0;
  const field = parts[i];
  const next = parts[i + 1];
  if (!field || !next) return;
  const end = staticGetterEnd(field);
  if (end !== undefined) return staticGetterBoundary(field, next, end, source, changes);
  const marker = source[next.startIndex];
  const asyncName =
    field.type === 'async' || (field.type === 'property_identifier' && field.text === 'async');
  if (marker !== '*' && !(marker === '[' && asyncName)) return;
  if (!asyncName && field.type !== 'get' && field.type !== 'set') return;
  if (lineBreak.test(source.slice(field.endIndex, next.startIndex))) return field.endIndex;
}

// A get, set or static modifier may be split from its member even on an
// error-free tree. Keep comments in the tree and restore their original spans.
function joinModifier(field: Parser.SyntaxNode, next: Parser.SyntaxNode, changes: Change[]) {
  let at = field.endIndex;
  for (let n = field.nextSibling; n && n.startIndex < next.startIndex; n = n.nextSibling) {
    if (n.type !== 'comment') continue;
    if (n.startIndex > at) changes.push({ at, end: n.startIndex, token: ' ' });
    changes.push({ at: n.startIndex, end: n.endIndex, token: '/**/' });
    at = n.endIndex;
  }
  if (at < next.startIndex) changes.push({ at, end: next.startIndex, token: ' ' });
}

// The grammar displaces a field or method named accessor into ERROR.
// A parameter list belongs to that name. A generator starts a new member.
function displacedAccessorBoundary(
  member: Parser.SyntaxNode,
  next: Parser.SyntaxNode,
  source: string,
  changes: Change[],
) {
  if (!lineBreak.test(source.slice(member.endIndex, next.startIndex))) return;
  if (next.type === '(' || next.type === '<') joinModifier(member, next, changes);
  else if (source[next.startIndex] === '*')
    changes.push({ at: member.endIndex, end: member.endIndex, token: ';' });
}

function followingMemberBoundary(
  member: Parser.SyntaxNode,
  next: Parser.SyntaxNode,
  hasError: boolean,
  source: string,
  changes: Change[],
) {
  if (member.type === 'accessor' && member.parent?.isError)
    return displacedAccessorBoundary(member, next, source, changes);
  if (next.type === 'index_signature' && member.text === 'static') {
    projectStaticIndex(member, next.firstChild, changes);
    joinModifier(member, next, changes);
    return;
  }
  if (next.type !== 'method_definition' && !isField(next)) return;
  const end = fieldEnd(member);
  if (end === undefined || !lineBreak.test(source.slice(end, next.startIndex))) return;
  const name = member.lastNamedChild?.text ?? member.text;
  const marker = source[next.startIndex];
  const accessor =
    (name === 'get' || name === 'set') && next.type === 'method_definition' && marker !== '*';
  if (accessor || (name === 'static' && member.text === name)) joinModifier(member, next, changes);
  else if (hasError && ['*', '['].includes(marker)) changes.push({ at: end, end, token: ';' });
}

// After a class modifier the TS grammar can read "accessor" as the name,
// displacing the real key into an error or a second field. Keep ordinary
// fields named accessor and respect line terminators after the modifier.
function staticAccessorModifier(
  member: Parser.SyntaxNode,
  next: Parser.SyntaxNode | undefined,
  parts: readonly Parser.SyntaxNode[],
  source: string,
) {
  if (next?.firstChild?.type === 'accessor' && member.text === 'static') return next.firstChild;
  const prefix = parts.findIndex(
    (child) =>
      child.type === 'static' || child.type === 'abstract' || child.type === 'override_modifier',
  );
  if (prefix < 0) return;
  const index = prefix + (parts[prefix + 1]?.type === 'override_modifier' ? 2 : 1);
  const modifier = parts[index];
  if (modifier?.text !== 'accessor') return;
  const key = parts[index + 1] ?? member.nextSibling;
  if (!key || (!modifier.isError && !key.isError && key.type !== 'public_field_definition')) return;
  if (!lineBreak.test(source.slice(modifier.endIndex, key.startIndex))) return modifier;
}

// The grammar accepts readonly on an index signature, but parses static
// as a computed property. Project the accepted token and recover its source
// text before deciding which side of the class owns the signature.
function projectStaticIndex(
  modifier: Parser.SyntaxNode,
  next: Parser.SyntaxNode | null,
  changes: Change[],
) {
  changes.push({ at: modifier.startIndex, end: modifier.endIndex, token: 'readonly' });
  if (next?.type === 'readonly')
    changes.push({ at: next.startIndex, end: next.endIndex, token: ' ' });
}

function staticIndexChanges(parts: readonly Parser.SyntaxNode[], changes: Change[]) {
  const [modifier, second] = parts;
  if (modifier?.type !== 'static') return;
  const key = second?.type === 'readonly' ? parts[2] : second;
  if (key?.type === 'computed_property_name' && key.hasError)
    projectStaticIndex(modifier, second, changes);
}

function collectModifierChanges(
  member: Parser.SyntaxNode,
  next: Parser.SyntaxNode | undefined,
  hasAccessors: boolean,
  source: string,
  changes: Change[],
) {
  // A line break before the parameters of a method named abstract
  // stays inside the method. Preserve any comments while parsing its name.
  if (member.type === 'abstract_method_signature' && member.childForFieldName('name')?.isMissing) {
    const parts = member.children.filter((node) => node.type !== 'comment' && !node.isMissing);
    const i = parts.findIndex((node) => node.type === 'abstract');
    const next = parts[i + 1];
    if (i >= 0 && next && lineBreak.test(source.slice(parts[i].endIndex, next.startIndex)))
      joinModifier(parts[i], next, changes);
    return;
  }
  const boundary = member.type === 'method_definition' || (isField(member) && member.hasError);
  const accessor = hasAccessors && member.type === 'public_field_definition';
  if (!boundary && !accessor) return;
  const parts = member.children.filter((child) => child.type !== 'comment');
  if (boundary && member.type === 'public_field_definition') staticIndexChanges(parts, changes);
  const at = boundary ? modifierBoundary(parts, source, changes) : undefined;
  if (at !== undefined) changes.push({ at, end: at, token: ';' });
  const modifier = accessor && staticAccessorModifier(member, next, parts, source);
  if (modifier) changes.push({ at: modifier.startIndex, end: modifier.endIndex, token: ' ' });
}

function insertionPoints(root: Parser.SyntaxNode, source: string) {
  const changes: Change[] = [];
  const accessors = source.includes('accessor');
  for (const body of root.descendantsOfType('class_body')) {
    // Consecutive recovered fields can share one ERROR wrapping their methods.
    const members = body.children
      .flatMap((child) => (child.isError ? child.children : child))
      .filter((child) => child.type !== 'comment' && !child.isMissing);
    for (const [index, member] of members.entries()) {
      const next = members[index + 1];
      collectModifierChanges(member, next, accessors, source, changes);
      if (next) followingMemberBoundary(member, next, root.hasError, source, changes);
    }
  }
  return changes;
}

/** ECMA-262 §12.10. Some ambiguous members parse cleanly with a different owner. */
export function classFieldChanges(root: Parser.SyntaxNode, source: string): Change[] {
  if (!source.includes('class')) return [];
  if (
    !root.hasError &&
    !/\b(?:get|set|static|async)[^\S\r\n\u2028\u2029]*(?:[\r\n\u2028\u2029]|\/[*/])/u.test(source)
  )
    return [];
  return insertionPoints(root, source);
}

/** Check that each proposed repair preserved its declaration at the original site. */
export function validClassFieldChanges(
  root: Parser.SyntaxNode,
  changes: readonly Change[],
): boolean {
  if (!changes.length) return true;
  const pending = new Set(changes.filter((c) => c.token === ';').map((c) => c.at));
  if (pending.size) {
    for (const field of root.descendantsOfType(['field_definition', 'public_field_definition'])) {
      if (!field.childForFieldName('value')) pending.delete(field.endIndex);
    }
  }
  const indices = new Set(changes.filter((c) => c.token === 'readonly').map((c) => c.at));
  if (indices.size) {
    for (const signature of root.descendantsOfType('index_signature'))
      indices.delete(signature.startIndex);
  }
  return pending.size === 0 && indices.size === 0;
}
