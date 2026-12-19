import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { JS_INITIALIZER_WRAPPERS, TS_INITIALIZER_WRAPPERS } from '../../ts-js-hoc-utils.js';
import { methodPropertyKeyQuery } from './identifiers.js';

type FieldKind = 'public_field_definition' | 'field_definition';
const functions = new Set(['arrow_function', 'function_expression', 'generator_function']);
const wrappers = new Set(TS_INITIALIZER_WRAPPERS.flat());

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
  const values = [
    ...direct,
    ...initializerChains(kind).map((chain) =>
      chain.reduceRight((value, wrapper) => '(' + wrapper + ' ' + value + ')', inner),
    ),
  ];
  const pattern = (names: string) =>
    `(${kind} ${key}: ${names} value: [${values.join(' ')}])${outer}`;
  return [
    pattern(`[(property_identifier) (private_property_identifier)] ${name}`),
    pattern(
      `[(string) (number) (computed_property_name ${methodPropertyKeyQuery})] ${name}${literal}`,
    ),
  ].join('\n');
}

/** Drop the property twin only for a wrapper chain declared by the query. */
export function closureFieldInitializer(field: SyntaxNode | undefined): SyntaxNode | undefined {
  if (field?.type !== 'public_field_definition' && field?.type !== 'field_definition') return;
  let value = field.childForFieldName('value');
  if (!value) return;
  if (functions.has(value.type)) return value;
  const chain: string[] = [];
  while (value && wrappers.has(value.type)) {
    chain.push(value.type);
    value = value.namedChildren.find((child) => !child.isExtra) ?? null;
  }
  if (!value || !functions.has(value.type)) return;
  const matched = initializerChains(field.type).some(
    (steps) => steps.length === chain.length && steps.every((step, index) => step === chain[index]),
  );
  return matched ? value : undefined;
}

/** The field carries its written signature even when the body is parenthesized. */
export function enclosingCallableField(fn: SyntaxNode): SyntaxNode | undefined {
  if (!functions.has(fn.type)) return;
  let parent = fn.parent;
  while (parent && wrappers.has(parent.type)) parent = parent.parent;
  if (parent?.type === 'public_field_definition' || parent?.type === 'field_definition')
    return parent;
}
