import type { ParameterTypeClass } from 'gitnexus-shared';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { integerLiteralValue, splitIntegerLiteral } from './integer-literal.js';

/** Conditions with a direct interpretation on one deduced type. More complex
 * definitions, including requires-expressions, remain opaque. */
export type ConceptCondition =
  | { readonly kind: 'opaque' }
  | { readonly kind: 'variable'; readonly value?: boolean }
  | { readonly kind: 'constant'; readonly value: boolean }
  | { readonly kind: 'trait'; readonly name: string }
  | { readonly kind: 'size'; readonly operator: string; readonly bytes: number };

type Definition = { readonly at: number; readonly condition: ConceptCondition };
type Declarations = Map<string, Definition>;
type Tokens = (node: SyntaxNode) => readonly string[];
const byTree = new WeakMap<SyntaxNode['tree'], Map<number, Declarations>>();

function parseConceptCondition(
  tokens: readonly string[],
  parameter: string,
): ConceptCondition | undefined {
  const [first, second, third, fourth, fifth, last] = tokens;
  if (tokens.length === 1 && (first === 'true' || first === 'false'))
    return { kind: 'constant', value: first === 'true' };
  if (tokens.length !== 6) return;
  if (
    first === 'std' &&
    second === '::' &&
    third.endsWith('_v') &&
    fourth === '<' &&
    fifth === parameter &&
    last === '>'
  )
    return { kind: 'trait', name: third };
  if (first !== 'sizeof' || second !== '(' || third !== parameter || fourth !== ')') return;
  const literal = splitIntegerLiteral(last);
  const bytes = literal && integerLiteralValue(literal.digits);
  if (bytes !== undefined && bytes <= Number.MAX_SAFE_INTEGER)
    return { kind: 'size', operator: fifth, bytes: Number(bytes) };
}

function definitionOf(declaration: SyntaxNode, tokens: Tokens) {
  const node = declaration.lastNamedChild;
  if (!node || node.hasError) return;
  if (node.type === 'concept_definition') {
    const name = node.childForFieldName('name')?.text;
    const parameters = declaration.childForFieldName('parameters');
    const parameter = parameters?.firstNamedChild;
    const id = parameter?.firstNamedChild;
    const body = node.lastNamedChild;
    if (
      !name ||
      !body ||
      !id ||
      parameters?.namedChildCount !== 1 ||
      parameter?.type !== 'type_parameter_declaration' ||
      declaration.namedChildCount !== 2
    )
      return;
    const condition = parseConceptCondition(tokens(body), id.text) ?? { kind: 'opaque' as const };
    return { name, condition };
  }
  // A variable template can appear in exactly the same grammar position.
  // Even a constant true value does not give its uses concept identity.
  const init = node.childForFieldName('declarator');
  if (init?.type !== 'init_declarator') return;
  const id = init.childForFieldName('declarator');
  // An explicit or partial specialization can change the primary's value.
  // Register it under the same name to make the whole group indeterminate.
  const specialized = id?.type === 'template_function';
  const name = specialized ? id.childForFieldName('name')?.text : id?.text;
  const value = init.childForFieldName('value')?.type;
  const condition: ConceptCondition =
    !specialized && (value === 'true' || value === 'false')
      ? { kind: 'variable', value: value === 'true' }
      : { kind: 'variable' };
  return { name, condition };
}

function definitions(scope: SyntaxNode, tokens: Tokens): Declarations {
  let scopes = byTree.get(scope.tree);
  if (!scopes) {
    scopes = new Map();
    byTree.set(scope.tree, scopes);
  }
  const cached = scopes.get(scope.id);
  if (cached) return cached;
  const result: Declarations = new Map();
  for (const declaration of scope.namedChildren) {
    if (declaration.type !== 'template_declaration') continue;
    const entry = definitionOf(declaration, tokens);
    if (!entry?.name) continue;
    // A specialization invalidates the value, but cannot move the point
    // at which the primary starts hiding an enclosing declaration.
    const first = result.get(entry.name);
    result.set(entry.name, {
      at: first?.at ?? declaration.endIndex,
      condition: first ? { kind: 'variable' } : entry.condition,
    });
  }
  scopes.set(scope.id, result);
  return result;
}

/** Walk only enclosing declaration lists, stopping at the nearest claim.
 * Cache by tree and numeric scope id, since syntax wrappers may be recreated. */
export function localConceptCondition(
  use: SyntaxNode,
  name: string,
  tokens: Tokens,
): ConceptCondition | undefined {
  if (use.parent?.type === 'qualified_identifier') return;
  for (let scope = use.parent; scope; scope = scope.parent) {
    if (
      scope.type !== 'translation_unit' &&
      scope.type !== 'declaration_list' &&
      scope.type !== 'field_declaration_list'
    )
      continue;
    const entry = definitions(scope, tokens).get(name);
    if (entry && entry.at <= use.startIndex) return entry.condition;
  }
}

// Widths common to the provider's LP64 and LLP64 targets. Exclude long,
// pointers and record layouts. The normalized base alone loses integer width.
const BYTE_WIDTHS = new Map([
  ['char', 1],
  ['signed char', 1],
  ['unsigned char', 1],
  ['short', 2],
  ['unsigned short', 2],
  ['int', 4],
  ['unsigned int', 4],
  ['float', 4],
  ['long long', 8],
  ['unsigned long long', 8],
  ['double', 8],
]);

export function conceptSizeTest(
  condition: Extract<ConceptCondition, { kind: 'size' }>,
  shape: ParameterTypeClass | undefined,
): boolean | undefined {
  if (shape?.indirection !== 'value') return;
  const bytes = BYTE_WIDTHS.get(shape.typeIdentity ?? shape.base);
  if (bytes === undefined) return;
  switch (condition.operator) {
    case '<':
      return bytes < condition.bytes;
    case '<=':
      return bytes <= condition.bytes;
    case '>':
      return bytes > condition.bytes;
    case '>=':
      return bytes >= condition.bytes;
    case '==':
      return bytes === condition.bytes;
    case '!=':
      return bytes !== condition.bytes;
  }
}
