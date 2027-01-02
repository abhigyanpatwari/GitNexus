import { decodeIdentifierEscapes, decodeStringLiteral } from '../../utils/ecmascript-literals.js';
import { opaqueSpans } from '../../utils/type-parameters.js';
import { isLexicalDeclaration } from '../javascript/lexical-declarations.js';
import { legacyNumericPropertyValue } from '../javascript/numeric-properties.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';

/** Skip only whitespace and comments recognized by the grammar. */
export function afterTrivia(root: SyntaxNode, source: string, at: number) {
  while (at < source.length) {
    if (/\s/u.test(source[at])) {
      at++;
      continue;
    }
    if (source[at] !== '/') break;
    const node = root.descendantForIndex(at);
    if (node.type !== 'comment' || node.startIndex !== at || node.endIndex <= at) break;
    at = node.endIndex;
  }
  return at;
}

/** Decode ECMAScript identifier escapes without changing written graph identities. */
export const canonicalTypeScriptName = (name: string): string => decodeIdentifierEscapes(name);

/** Both grammars give the spelling undefined its own node even in binding positions. */
export function isValueIdentifier(
  node: SyntaxNode | null | undefined,
): node is SyntaxNode & { type: 'identifier' | 'undefined' } {
  return node?.type === 'identifier' || node?.type === 'undefined';
}

/** Only modifiers written on constructor parameters introduce instance keys. */
export function hasParameterPropertyModifier(tokens: readonly SyntaxNode[]) {
  return tokens.some(
    (token) =>
      token.type === 'accessibility_modifier' ||
      token.type === 'readonly' ||
      token.type === 'override_modifier',
  );
}

/** A property read uses its getter's result. Calling the property invokes the returned value. */
export function staticGetterKey(scope: string) {
  return 'get ' + scope;
}

export function unwrappedType(type: SyntaxNode | null | undefined) {
  while (type?.type === 'parenthesized_type') {
    type = type.namedChildren.find((child) => child && !child.isExtra);
  }
  return type;
}

export function numericType(value: string) {
  return value.endsWith('n') ? 'bigint' : 'number';
}

/** Primitive defaults on both fields and constructor parameter properties. */
export function primitiveInitializerType(value: SyntaxNode | null) {
  if (!value) return;
  if (value.type === 'number') return numericType(value.text);
  if (value.type === 'string' || value.type === 'template_string') return 'string';
  if (value.type === 'true' || value.type === 'false') return 'boolean';
}

// Both typed grammars can parse the last component of `v as N.T.U` as a
// value read. Grouping and optional access both end the asserted type.
export function assertionTypeTail(node: SyntaxNode | null | undefined) {
  if (node?.type !== 'as_expression' && node?.type !== 'satisfies_expression') return;
  const member = node.parent;
  if (
    member?.type !== 'member_expression' ||
    member.hasError ||
    member.childForFieldName('optional_chain') ||
    node.lastNamedChild?.type !== 'nested_type_identifier'
  )
    return;
  const tail = member.childForFieldName('property');
  if (tail?.type === 'property_identifier') return tail;
}

/** Read a qualified name for heritage clauses and value aliases. Decode
 * identifier escapes in each component and ignore trivia around dots. */
export function qualifiedHeritageName(node: SyntaxNode): string | undefined {
  if (
    node.type !== 'member_expression' &&
    node.type !== 'nested_type_identifier' &&
    node.type !== 'nested_identifier'
  )
    return undefined;
  const parts: string[] = [];
  let current: SyntaxNode | null = node;
  while (
    current?.type === 'member_expression' ||
    current?.type === 'nested_type_identifier' ||
    current?.type === 'nested_identifier'
  ) {
    // In a nested type query the property field can point into the object.
    // The final named child belongs to this segment of the path.
    const member = current.lastNamedChild;
    if (!member || !['type_identifier', 'property_identifier', 'identifier'].includes(member.type))
      return undefined;
    parts.push(canonicalTypeScriptName(member.text));
    current = current.childForFieldName('object') ?? current.childForFieldName('module');
    if (current?.type === 'parenthesized_expression') current = unwrapLiteral(current);
  }
  if (!current || !['identifier', 'type_identifier'].includes(current.type)) return undefined;
  parts.push(canonicalTypeScriptName(current.text));
  parts.reverse();
  return parts.join('.');
}

export { canonicalModuleExportName } from '../../utils/ecmascript-literals.js';

export const JS_IDENT_PART = String.raw`[$_\p{ID_Start}][$\p{ID_Continue}\u200C\u200D]*`;
export const SIMPLE_IDENT_RE = new RegExp(`^${JS_IDENT_PART}$`, 'u');

export const keywordNames: ReadonlySet<string> = new Set(
  'break case catch class const continue debugger default delete do else enum export extends false finally for function if import in instanceof new null return super switch this throw true try typeof var void while with yield implements interface let package private protected public static await'.split(
    ' ',
  ),
);

// Module bindings are strict, including the decoded spellings of escapes.
export function isModuleBinding(spelling: string): boolean {
  const name = canonicalTypeScriptName(spelling);
  return (
    SIMPLE_IDENT_RE.test(name) && name !== 'arguments' && name !== 'eval' && !keywordNames.has(name)
  );
}

// A template's literal portions are opaque, but each substitution contains
// type syntax again. Object types can nest inside those substitutions.
function templatePartEnd(text: string, start: number, substitutions: number[], depth: number) {
  if (text[start] === '}') substitutions.pop();
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i++];
    if (ch === '\\') i++;
    else if (ch === '`') break;
    else if (ch === '$' && text[i] === '{') {
      substitutions.push(depth);
      return i + 1;
    }
  }
  return i;
}

function* typeLiteralSpans(text: string) {
  const substitutions: number[] = [];
  let depth = 0;
  for (let i = 0; i < text.length; ) {
    const start = i;
    const ch = text[i++];
    if (ch === '`' || (ch === '}' && substitutions.at(-1) === depth)) {
      i = templatePartEnd(text, start, substitutions, depth);
      yield { start, end: i };
    } else if (ch === '{') depth++;
    else if (ch === '}') depth--;
    else if ('\'"/'.includes(ch)) {
      const span = opaqueSpans(text, start).next().value;
      if (!span || span.start !== start) return;
      yield span;
      i = span.end;
    }
  }
}

/** A type can contain both identifier escapes and literal source spellings.
 * The latter are decoded exactly once, when comparing literal values. */
export function canonicalTypeSpelling(text: string) {
  if (!text.includes('\\')) return text;
  if (!/['"`]/u.test(text)) return canonicalTypeScriptName(text);
  let result = '';
  let from = 0;
  const spans =
    text.includes('`') && text.includes('${') ? typeLiteralSpans(text) : opaqueSpans(text, 0);
  for (const { start, end } of spans) {
    result += canonicalTypeScriptName(text.slice(from, start)) + text.slice(start, end);
    from = end;
  }
  return result + canonicalTypeScriptName(text.slice(from));
}

/** Query candidates for literalMethodName, which checks grouping and substitutions. */
const literalKeys = `(string) (number) (template_string) (parenthesized_expression)
  (unary_expression operator: ["+" "-"] argument: [(number) (parenthesized_expression)])`;
export const literalPropertyKeyQuery = `[${literalKeys}]`;

// Keep one flat choice. Nested choices lose the literal alternatives in the grammar.
export const methodPropertyKeyQuery = `[${literalKeys}
  (member_expression object: [(identifier) (parenthesized_expression)] property: (property_identifier))
  (subscript_expression object: [(identifier) (parenthesized_expression)]
    index: [(string) (template_string) (parenthesized_expression)])]`;

// A computed call can share the normal member capture once the lexical pass
// proves the value of its key. Other computed reads stay with index projection.
const computedMethod = `(subscript_expression
  object: [(identifier) (this) (super) (new_expression)] @reference.receiver
  index: [(identifier) (parenthesized_expression)
    (member_expression object: (identifier) property: (property_identifier))] @reference.name @computed.key)`;
export const computedMethodKeyQuery = `(call_expression
  function: [${computedMethod} (parenthesized_expression ${computedMethod})]) @reference.call.member`;

// Only escaped identifiers and literal keys need the graph's name decoder.
// Both negative predicates allow the alternative where their capture is absent.
export const graphMethodKeyQuery = String.raw`[
  (property_identifier) @name @_plain
  (private_property_identifier) @name @_plain
  (property_identifier) @name @name.literal @_escaped
  (private_property_identifier) @name @name.literal @_escaped
  (string) @name @name.literal
  (number) @name @name.literal
  (computed_property_name ${methodPropertyKeyQuery}) @name @name.literal
  (computed_property_name (identifier)) @name @name.literal
] (#not-match? @_plain "\\\\") (#not-match? @_escaped "^[^\\\\]*$")`;

// An escaped key needs the provider to infer the name from the callable's pair.
// Keep the ordinary identifier capture on the pair for the generic extractor.
export const graphCallablePairQuery = String.raw`
(pair
  key: (property_identifier) @name
  value: [(arrow_function) (function_expression)] @callable
  (#not-match? @name "\\\\")) @definition.function
(pair
  key: (property_identifier) @_key
  value: [(arrow_function) (function_expression)] @definition.function
  (#match? @_key "\\\\"))`;

/** ECMAScript well-known symbols (ECMA-262 §6.1.5.1 / §20.4.2 + Explicit Resource Management). */
const WELL_KNOWN_SYMBOLS: ReadonlySet<string> = new Set([
  'iterator',
  'asyncIterator',
  'hasInstance',
  'isConcatSpreadable',
  'match',
  'matchAll',
  'replace',
  'search',
  'species',
  'split',
  'toPrimitive',
  'toStringTag',
  'unscopables',
  'dispose',
  'asyncDispose',
]);

const decimalDigits = String.raw`\d(?:_?\d)*`;
const decimalInteger = String.raw`(?:0|[1-9](?:_?\d)*)`;
const decimalMantissa = String.raw`(?:${decimalInteger}(?:\.(?:${decimalDigits})?)?|\.${decimalDigits})`;
const decimalLiteral = new RegExp(
  `^(?:${decimalInteger}n|${decimalMantissa}(?:[eE][+-]?${decimalDigits})?)$`,
  'u',
);
const radixLiterals = [
  /^0[xX][\da-fA-F](?:_?[\da-fA-F])*n?$/u,
  /^0[oO][0-7](?:_?[0-7])*n?$/u,
  /^0[bB][01](?:_?[01])*n?$/u,
];

export function numericLiteralValue(spelling: string): number | bigint | undefined {
  const sign = spelling[0];
  const unsigned = sign === '-' || sign === '+' ? spelling.slice(1) : spelling;
  if (!decimalLiteral.test(unsigned) && !radixLiterals.some((pattern) => pattern.test(unsigned)))
    return undefined;
  const digits = unsigned.replaceAll('_', '');
  if (digits.endsWith('n')) {
    if (sign === '+') return undefined;
    const value = BigInt(digits.slice(0, -1));
    return sign === '-' ? -value : value;
  }
  const value = Number(digits);
  return sign === '-' ? -value : value;
}

/**
 * The decoded text of one static piece of an interpolated template: a
 * `string_fragment` as written, an `escape_sequence` decoded, or `null` for
 * anything else (a substitution, or an escape that cannot be decoded).
 */
export function templatePieceText(node: SyntaxNode): string | null {
  // A template's cooked value normalizes CRLF and CR line terminators to LF.
  if (node.type === 'string_fragment') return node.text.replace(/\r\n?/g, '\n');
  if (node.type === 'escape_sequence') return decodeStringLiteral(`\`${node.text}\``);
  return null;
}

/** A const assertion preserves the literal type, unlike a normal assertion. */
export function constAssertionOperand(value: SyntaxNode | null) {
  if (!value || (value.type !== 'as_expression' && value.type !== 'type_assertion')) return;
  const parts = value.namedChildren.filter((node) => node.type !== 'comment');
  if (value.type === 'as_expression')
    return value.children.some((node) => node.type === 'const') ? parts[0] : undefined;
  if (parts[0]?.children.some((node) => node.type === 'const')) return parts[1];
}

export function unwrapLiteral(node: SyntaxNode | null): SyntaxNode | null {
  while (node?.type === 'computed_property_name' || node?.type === 'parenthesized_expression') {
    node = node.namedChildren.find((child) => child.type !== 'comment') ?? null;
  }
  return node;
}

/** Reserve only keys that the lexical write pass can evaluate later. */
export function isLexicalPropertyKey(index: SyntaxNode | null) {
  const operand = unwrapLiteral(index);
  return operand?.type === 'identifier' || operand?.type === 'ternary_expression';
}

/** A leading sign is its own syntax node and can be separated from the operand by trivia. */
function signedNumericSpelling(
  node: SyntaxNode,
  context: 'argument' | 'property-key',
): string | undefined {
  if (node.type !== 'unary_expression') return undefined;
  const operator = node.childForFieldName('operator')?.text;
  const argument = node.childForFieldName('argument');
  // TypeScript widens signed arguments with grouped operands. A property key uses its runtime value.
  const operand = context === 'property-key' ? unwrapLiteral(argument) : argument;
  if ((operator === '-' || operator === '+') && operand?.type === 'number') {
    return operator + operand.text;
  }
}

export function signedNumericLiteral(
  node: SyntaxNode,
  context: 'argument' | 'property-key' = 'argument',
): string | undefined {
  const spelling = signedNumericSpelling(node, context);
  return spelling !== undefined && numericLiteralValue(spelling) !== undefined
    ? spelling
    : undefined;
}

/** A constant ECMAScript property key, shared by declarations and bracket calls. */
export function literalMethodName(node: SyntaxNode | null, filePath?: string): string | undefined {
  node = unwrapLiteral(node);
  if (!node) return undefined;
  if (
    node.type === 'template_string' &&
    node.namedChildren.some((child) => child.type === 'template_substitution')
  )
    return undefined;
  if (node.type === 'string' || node.type === 'template_string')
    return decodeStringLiteral(node.text) ?? undefined;
  const spelling = node.type === 'number' ? node.text : signedNumericSpelling(node, 'property-key');
  if (spelling === undefined) return undefined;
  let value = numericLiteralValue(spelling);
  if (value === undefined && filePath && /^[+-]?0\d/u.test(spelling)) {
    value = legacyNumericPropertyValue(node, filePath, spelling);
  }
  return value === undefined ? undefined : String(value);
}

const FUNCTION_SCOPE_TYPES: ReadonlySet<string> = new Set([
  'function_declaration',
  'generator_function_declaration',
  'function_expression',
  'generator_function',
  'arrow_function',
  'method_definition',
]);

const BLOCK_SCOPE_TYPES: ReadonlySet<string> = new Set([
  'program',
  'statement_block',
  'class_static_block',
  'switch_body',
]);

const NAMESPACE_DECL_TYPES: ReadonlySet<string> = new Set(['internal_module', 'module']);

const NAMED_DECL_TYPES: ReadonlySet<string> = new Set([
  'function_declaration',
  'generator_function_declaration',
  'function_signature',
  'class_declaration',
  'enum_declaration',
  ...NAMESPACE_DECL_TYPES,
  'abstract_class_declaration',
]);

function identifierMatches(node: SyntaxNode | null, name: string): boolean {
  return node !== null && canonicalTypeScriptName(node.text) === name;
}

export function patternDeclaresName(node: SyntaxNode | null, name: string): boolean {
  if (!node) return false;
  switch (node.type) {
    case 'identifier':
    case 'undefined':
    case 'shorthand_property_identifier_pattern':
      return identifierMatches(node, name);
    case 'variable_declarator':
      return patternDeclaresName(node.childForFieldName('name'), name);
    case 'pair_pattern':
      return patternDeclaresName(node.childForFieldName('value'), name);
    case 'assignment_pattern':
    case 'object_assignment_pattern':
      return patternDeclaresName(node.childForFieldName('left'), name);
    case 'required_parameter':
    case 'optional_parameter':
      return patternDeclaresName(node.childForFieldName('pattern'), name);
    case 'import_specifier':
      return patternDeclaresName(
        node.childForFieldName('alias') ?? node.childForFieldName('name'),
        name,
      );
    case 'object_pattern':
    case 'array_pattern':
    case 'rest_pattern':
    case 'variable_declaration':
    case 'formal_parameters':
    case 'import_clause':
    case 'import_require_clause':
    case 'named_imports':
    case 'namespace_import':
      break;
    default:
      if (!isLexicalDeclaration(node)) return false;
  }
  return node.namedChildren.some((child) => patternDeclaresName(child, name));
}

function unwrapDeclarationStatement(stmt: SyntaxNode): SyntaxNode | null {
  const target = stmt.type === 'export_statement' ? stmt.childForFieldName('declaration') : stmt;
  if (target?.type === 'ambient_declaration') {
    return target.namedChildren.find((child) => child.type !== 'comment') ?? null;
  }
  // A line break after a namespace can wrap it in an expression statement.
  const expression = target?.type === 'expression_statement' ? target.firstNamedChild : null;
  return expression?.type === 'internal_module' ? expression : target;
}

/** Empty and type-only namespaces leave the global value binding visible. */
function namespaceCreatesValue(node: SyntaxNode): boolean {
  const body = node.childForFieldName('body');
  return (
    body?.namedChildren.some((member) => {
      const declaration = unwrapDeclarationStatement(member);
      if (!declaration) return false;
      if (NAMESPACE_DECL_TYPES.has(declaration.type)) return namespaceCreatesValue(declaration);
      return (
        declaration.type !== 'comment' &&
        declaration.type !== 'type_alias_declaration' &&
        declaration.type !== 'interface_declaration'
      );
    }) ?? false
  );
}

function statementDeclaresName(stmt: SyntaxNode, name: string): boolean {
  const target = unwrapDeclarationStatement(stmt);
  if (!target) return false;
  // Only lexical declarations shadow a binding inside a block or loop.
  // hasHoistedVar checks `var` at the enclosing function or program boundary.
  if (isLexicalDeclaration(target)) return patternDeclaresName(target, name);
  // Only the left side of `import Local = Namespace` declares a binding.
  if (target.type === 'import_alias')
    return identifierMatches(
      target.namedChildren.find((child) => child.type === 'identifier') ?? null,
      name,
    );
  if (NAMED_DECL_TYPES.has(target.type)) {
    let identifier = target.childForFieldName('name');
    if (NAMESPACE_DECL_TYPES.has(target.type)) {
      while (identifier?.type === 'nested_identifier' || identifier?.type === 'member_expression') {
        identifier = identifier.childForFieldName('object');
      }
      return identifierMatches(identifier, name) && namespaceCreatesValue(target);
    }
    return identifierMatches(identifier, name);
  }
  if (target.type === 'import_statement') {
    const clause =
      target.namedChildren.find(
        (child) => child.type === 'import_clause' || child.type === 'import_require_clause',
      ) ?? null;
    return patternDeclaresName(clause, name);
  }
  return false;
}

const VAR_HOIST_BOUNDARIES: ReadonlySet<string> = new Set([
  ...FUNCTION_SCOPE_TYPES,
  'class_static_block',
  ...NAMESPACE_DECL_TYPES,
  'program',
]);

function hasHoistedVar(hoistRoot: SyntaxNode, name: string): boolean {
  const stack: SyntaxNode[] = [...hoistRoot.namedChildren];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur) continue;
    if (cur.type === 'variable_declaration' && patternDeclaresName(cur, name)) return true;
    if (
      cur.type === 'for_in_statement' &&
      cur.children.some((c) => c.type === 'var') &&
      patternDeclaresName(cur.childForFieldName('left'), name)
    ) {
      return true;
    }
    if (VAR_HOIST_BOUNDARIES.has(cur.type)) continue;
    for (const child of cur.namedChildren) stack.push(child);
  }
  return false;
}

function functionBindsSymbol(scope: SyntaxNode, name: string): boolean {
  // Declarations and named expressions both bind their name inside the function.
  // A method's property name does not introduce a lexical binding.
  if (
    scope.type !== 'method_definition' &&
    identifierMatches(scope.childForFieldName('name'), name)
  )
    return true;
  const params = scope.childForFieldName('parameters') ?? scope.childForFieldName('parameter');
  return patternDeclaresName(params, name);
}

function loopBindsSymbol(scope: SyntaxNode, name: string): boolean {
  if (scope.type === 'for_statement') {
    const init = scope.childForFieldName('initializer');
    return !!init && isLexicalDeclaration(init) && patternDeclaresName(init, name);
  }
  const left = scope.childForFieldName('left');
  if (!left) return false;
  const lexical = scope.children.some(
    (child) => child.type === 'let' || child.type === 'const' || child.type === 'using',
  );
  return (lexical || isLexicalDeclaration(left)) && patternDeclaresName(left, name);
}

function scopeBindsSymbol(scope: SyntaxNode, child: SyntaxNode, name: string): boolean {
  if (FUNCTION_SCOPE_TYPES.has(scope.type)) return functionBindsSymbol(scope, name);
  switch (scope.type) {
    case 'class':
    case 'class_declaration':
      return (
        child.id === scope.childForFieldName('body')?.id &&
        identifierMatches(scope.childForFieldName('name'), name)
      );
    case 'catch_clause':
      return patternDeclaresName(scope.childForFieldName('parameter'), name);
    case 'for_statement':
    case 'for_in_statement':
      return loopBindsSymbol(scope, name);
    case 'switch_body':
      return scope.namedChildren.some(
        (clause) =>
          (clause.type === 'switch_case' || clause.type === 'switch_default') &&
          clause.namedChildren.some((stmt) => statementDeclaresName(stmt, name)),
      );
    default:
      return (
        BLOCK_SCOPE_TYPES.has(scope.type) &&
        scope.namedChildren.some((stmt) => statementDeclaresName(stmt, name))
      );
  }
}

// All well-known symbol accesses in the same tree share the program's
// binding. Local shadows still depend on the path to each individual use.
const programSymbol = new WeakMap<SyntaxNode['tree'], boolean>();

/** Check for a nearer binding between this use and its declaring scope. */
export function isSymbolShadowed(
  node: SyntaxNode,
  name: string,
  stopBefore?: SyntaxNode | null,
): boolean {
  for (let child = node; child.parent; child = child.parent) {
    const scope = child.parent;
    if (scope.id === stopBefore?.id) break;
    // A computed method key is evaluated outside the method's own scope.
    if (scope.type === 'method_definition' && child.id === scope.childForFieldName('name')?.id)
      continue;
    const cache = name === 'Symbol' && scope.type === 'program' ? programSymbol : undefined;
    const previous = cache?.get(scope.tree);
    if (previous !== undefined) return previous;
    // Defaults see parameter bindings but cannot see var declarations in the body.
    const bound =
      scopeBindsSymbol(scope, child, name) ||
      (child.type !== 'formal_parameters' &&
        VAR_HOIST_BOUNDARIES.has(scope.type) &&
        hasHoistedVar(scope, name));
    cache?.set(scope.tree, bound);
    if (bound) return true;
  }
  return false;
}

/** Canonical `[Symbol.<name>]` key for ECMAScript well-known symbols, or undefined. */
export function wellKnownSymbolMethodName(
  node: SyntaxNode | null,
  context: 'property' | 'typed-initializer' = 'property',
): string | undefined {
  const access = unwrapLiteral(node);
  if (access?.type !== 'member_expression' && access?.type !== 'subscript_expression') return;
  const receiver = access.childForFieldName('object');
  // A literal read is precise at the use, on object methods and with an
  // exact annotation. Class members require the direct Symbol.name spelling.
  if (
    (access.type === 'subscript_expression' || receiver?.type === 'parenthesized_expression') &&
    context === 'property' &&
    node?.parent?.type !== 'subscript_expression' &&
    !(node?.type === 'computed_property_name' && node.parent?.parent?.type === 'object')
  )
    return;
  const object = unwrapLiteral(receiver);
  const property = access.childForFieldName('property');
  const name =
    property?.type === 'property_identifier'
      ? canonicalTypeScriptName(property.text)
      : literalMethodName(access.childForFieldName('index'));
  if (
    object?.type !== 'identifier' ||
    canonicalTypeScriptName(object.text) !== 'Symbol' ||
    !name ||
    !WELL_KNOWN_SYMBOLS.has(name) ||
    isSymbolShadowed(object, 'Symbol')
  ) {
    return undefined;
  }
  return `[Symbol.${name}]`;
}

export function methodPropertyName(node: SyntaxNode | null, filePath?: string): string | undefined {
  if (node?.type === 'property_identifier' || node?.type === 'private_property_identifier')
    return node.text.includes('\\') ? canonicalTypeScriptName(node.text) : undefined;
  const key = literalMethodName(node, filePath);
  return key === undefined ? wellKnownSymbolMethodName(node) : stringMethodName(key);
}

export function stringMethodName(key: string) {
  // String keys can spell a private name or a well-known symbol. Retain bracket
  // notation for those strings, including strings that themselves spell this encoding.
  return key.startsWith('#') || key.startsWith('[Symbol.') || key.startsWith('["')
    ? `[${JSON.stringify(key)}]`
    : key;
}
