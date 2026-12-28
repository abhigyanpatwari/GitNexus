import type { SymbolDefinition } from 'gitnexus-shared';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import {
  wrapInitializerChain,
  JS_INITIALIZER_WRAPPERS,
  TS_INITIALIZER_WRAPPERS,
} from '../../ts-js-hoc-utils.js';
import { graphMethodKeyQuery, methodPropertyKeyQuery, unwrappedType } from './identifiers.js';
import { callableKinds as functions } from './unbound-callables.js';

type FieldKind = 'public_field_definition' | 'field_definition';
const wrappers = new Set(TS_INITIALIZER_WRAPPERS.flat());

export function isClassField(node: SyntaxNode): node is SyntaxNode & { type: FieldKind } {
  return node.type === 'public_field_definition' || node.type === 'field_definition';
}

/** The field query captures the initializer as the method declaration. The
 * key precedes that range, whereas a method definition encloses its key. */
export function isCallableFieldDefinition(def: SymbolDefinition): boolean {
  const { nameRange: key, declarationRange: value } = def;
  if (def.type !== 'Method' || !def.ownerId || !key || !value) return false;
  return (
    key.endLine < value.startLine ||
    (key.endLine === value.startLine && key.endCol <= value.startCol)
  );
}

/** Keys and arrow parameters can spell modifiers. Only the grammar token counts. */
export function hasMethodModifier(node: SyntaxNode, token: string): boolean {
  for (let i = 0, count = node.childCount; i < count; i++) {
    const type = node.child(i)?.type;
    if (type === token) return true;
    if (type === 'property_identifier') break;
  }
  return false;
}

export function isStaticField(field: SyntaxNode): boolean {
  return hasMethodModifier(field, 'static');
}

function initializerChains(kind: FieldKind) {
  return kind === 'field_definition' ? JS_INITIALIZER_WRAPPERS : TS_INITIALIZER_WRAPPERS;
}

/** Both passes match the same initializer. The graph uses the field's range
 * to deduplicate its Property, and the scope pass binds the function body. */
export function callableFieldQuery(kind: FieldKind, phase: 'graph' | 'scope'): string {
  const key = kind === 'field_definition' ? 'property' : 'name';
  const name = phase === 'graph' ? '@name' : '@declaration.name';
  const literalKey = kind === 'field_definition' ? ' @literal.key' : '';
  const literal = phase === 'graph' ? ' @name.literal' : literalKey;
  const tag = phase === 'scope' ? ' @declaration.method' : '';
  const direct = [...functions].map((type) => '(' + type + ')' + tag);
  const inner = '[' + direct.join(' ') + ']';
  const outer = phase === 'graph' ? ' @definition.method' : '';
  const property = phase === 'graph' ? '@definition.property' : '@declaration.property';
  // Data fields have no callable capture. Only direct literal keys give
  // the property a stable name without evaluating a computed expression.
  const dataKey = '[(string) (number) (computed_property_name [(string) (number)])]';
  const values = [
    ...direct,
    ...initializerChains(kind).map((chain) => wrapInitializerChain(inner, chain)),
  ];
  // Capture the key in each alternative to compile the initializer chains once.
  const callableKeys =
    phase === 'graph'
      ? graphMethodKeyQuery
      : `[
    (property_identifier) ${name}
    (private_property_identifier) ${name}
    (string) ${name}${literal}
    (number) ${name}${literal}
    (computed_property_name ${methodPropertyKeyQuery}) ${name}${literal}
  ]`;
  return [
    `(${kind} ${key}: ${dataKey} ${name}${literal}) ${property}`,
    `(${kind} ${key}: ${callableKeys} value: [${values.join(' ')}])${outer}`,
  ].join('\n');
}

/** Drop the property twin only for a wrapper chain declared by the query. */
export function closureFieldInitializer(field: SyntaxNode | undefined): SyntaxNode | undefined {
  if (!field || !isClassField(field)) return;
  let value = field.childForFieldName('value');
  if (!value) return;
  if (functions.has(value.type)) return value;
  const chain: string[] = [];
  while (value && wrappers.has(value.type)) {
    chain.push(value.type);
    value =
      value.namedChildren.find((child) => !child.isExtra && child.type !== 'type_arguments') ??
      null;
  }
  if (!value || !functions.has(value.type)) return;
  const matched = initializerChains(field.type).some(
    (steps) => steps.length === chain.length && steps.every((step, index) => step === chain[index]),
  );
  return matched ? value : undefined;
}

/** Locate the declaration even when the initializer is parenthesized or asserted. */
export function initializerParent(fn: SyntaxNode): SyntaxNode | null {
  let parent = fn.parent;
  while (parent && wrappers.has(parent.type)) parent = parent.parent;
  return parent;
}

/** The field carries its written signature even when the body is parenthesized. */
export function enclosingCallableField(fn: SyntaxNode): SyntaxNode | undefined {
  if (!functions.has(fn.type)) return;
  const parent = initializerParent(fn);
  if (parent && isClassField(parent)) return parent;
}

/** A declaration annotation takes precedence over the outermost assertion.
 * Parentheses, non-null assertions and satisfies all preserve the callable type. */
export function assignedCallableType(owner: SyntaxNode, initializer: SyntaxNode) {
  const annotation = owner.childForFieldName('type')?.lastNamedChild;
  if (annotation) return unwrappedType(annotation);
  let assertion: SyntaxNode | undefined;
  for (let node = initializer.parent; node && wrappers.has(node.type); node = node.parent) {
    if (node.type === 'as_expression' || node.type === 'type_assertion') assertion = node;
  }
  if (assertion) return unwrappedType(castTarget(assertion));
}

/** The asserted type ignores comments on either side of the angle brackets. */
export function castTarget(node: SyntaxNode): SyntaxNode | undefined {
  if (node.type === 'as_expression') {
    const parts = node.namedChildren;
    for (let i = parts.length - 1; i >= 0; i--) {
      const type = parts[i];
      if (type && !type.isExtra) return type;
    }
    return;
  }
  if (node.type !== 'type_assertion') return;
  const args = node.namedChildren.find((child) => child?.type === 'type_arguments');
  return args?.namedChildren.find((child) => !!child && !child.isExtra) ?? undefined;
}

// Only one function arm and one nullish literal can share a single signature.
export function nullableCallable(type: SyntaxNode | undefined) {
  if (type?.type !== 'union_type') return;
  const arms = type.namedChildren.filter((part) => !part.isExtra).map(unwrappedType);
  if (arms.length !== 2) return;
  const signature = arms.find((part) => part?.type === 'function_type');
  const missing = arms.find((part) => part?.type === 'literal_type')?.firstNamedChild?.type;
  if (signature && (missing === 'undefined' || missing === 'null'))
    return { signature, missing } as const;
}

/** An assigned function may ignore arguments required by its field or assertion.
 * An indirect type needs checker evidence. JavaScript accepts extra arguments. */
export function callableFieldSignature(
  field: SyntaxNode,
  initializer: SyntaxNode,
): SyntaxNode | undefined {
  if (field.type !== 'public_field_definition') return;
  const type = assignedCallableType(field, initializer);
  if (!type) return initializer;
  return type.type === 'function_type' ? type : nullableCallable(type)?.signature;
}
