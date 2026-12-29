import type {
  IndexOperand,
  NameClaimResult,
  ParameterTypeClass,
  ParsedFile,
} from 'gitnexus-shared';
import { compareCodeUnits } from '../../../../lib/utils.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { ElementAccessRoute } from '../../scope-resolution/contract/scope-resolver.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import {
  extractTemplateArguments,
  typeApplicationArguments,
} from '../../utils/template-arguments.js';
import {
  CPP_FUNDAMENTAL_POINTEE,
  CPP_STANDARD_INDEX_CONTAINER,
  stripCppSpecifiers,
} from './interpret.js';
import type { CppCaptureSideChannel } from './capture-side-channel.js';
import { recordCppAliasObject, recordCppSubscriptObject } from './implicit-object.js';
import {
  cppDeclaredIndexKey,
  cppExpressionOperand,
  cppIndexDeclaration,
  cppIndexSubscripts,
  cppIndexValueType,
  cppLexicalOperand,
  registerCppIndexDeclarations,
  resetCppIndexDeclarations,
  shadowsCppIndexContainer,
} from './index-declarations.js';

const NON_ARITHMETIC_EXPRESSIONS = new Set([
  '<capturing-lambda>',
  '<lambda>',
  '<function>',
  '<std-string>',
]);
const NON_CLASS_KEY_EXPRESSIONS = new Set(['<zero>', ...NON_ARITHMETIC_EXPRESSIONS]);

const STRING_NODES = new Set(['string_literal', 'raw_string_literal']);

const RECEIVER_EXPRESSIONS = new Set([
  'assignment_expression',
  'binary_expression',
  'conditional_expression',
  'unary_expression',
  'update_expression',
  'cast_expression',
  'subscript_argument_list',
  'subscript_expression',
  'field_expression',
  'call_expression',
  'parenthesized_expression',
  'argument_list',
  'expression_statement',
  'return_statement',
]);

/** Match only an expression in the function's outer block. An if-initializer,
 * nested block or lambda can introduce a distinct binding of the same name. */
function directFunctionParameters(subscript: SyntaxNode): SyntaxNode | undefined {
  let node = subscript;
  while (node.parent && RECEIVER_EXPRESSIONS.has(node.parent.type)) node = node.parent;
  const body = node.parent;
  if (body?.type !== 'compound_statement' || body.parent?.type !== 'function_definition') {
    return undefined;
  }
  const declaration = body.parent.childForFieldName('declarator');
  if (declaration?.type !== 'function_declarator') return undefined;
  return declaration.childForFieldName('parameters') ?? undefined;
}

/** Count built-in pointer/array dimensions, including references to arrays.
 * A class or a function declarator contributes no dimension of its own. */
function builtinParameterDepth(parameter: SyntaxNode, name: string): number {
  let node = parameter.childForFieldName('declarator');
  let depth = 0;
  while (node) {
    if (node.type === 'identifier') return node.text === name ? depth : 0;
    if (node.type === 'pointer_declarator' || node.type === 'array_declarator') {
      depth++;
    } else if (node.type !== 'parenthesized_declarator' && node.type !== 'reference_declarator') {
      return 0;
    }
    node = node.childForFieldName('declarator') ?? node.firstNamedChild;
  }
  return 0;
}

/** Array and multi-pointer parameters can lack a lexical type binding. Their
 * declarators still prove which subscript operations are built in. */
function cppLiteralIndex(subscript: SyntaxNode, value: string): IndexOperand {
  let receiver = subscript.childForFieldName('argument');
  let depth = 1;
  while (receiver?.type === 'subscript_expression') {
    depth++;
    receiver = receiver.childForFieldName('argument');
  }
  if (receiver?.type === 'identifier') {
    const name = receiver.text;
    const parameters = directFunctionParameters(subscript);
    if (parameters?.namedChildren.some((p) => builtinParameterDepth(p, name) >= depth)) {
      return { kind: 'rejected' };
    }
  }
  return { kind: 'literal', value };
}

const stringCharacters: Readonly<Record<string, string>> = {
  L: 'wchar_t',
  u8: 'char8_t',
  u: 'char16_t',
  U: 'char32_t',
};

function stringPointer(node: SyntaxNode): string | undefined {
  const parts =
    node.type === 'concatenated_string'
      ? node.namedChildren.filter((child) => !child.isExtra)
      : [node];
  if (!parts.every((part) => STRING_NODES.has(part.type))) return;
  // Adjacent ordinary literals take the encoding of the prefixed literal.
  const prefixed = parts.map((part) => /^(u8|u|U|L)/.exec(part.text)?.[1]).find(Boolean);
  return `<string>.${stringCharacters[prefixed ?? ''] ?? 'char'}`;
}

type NumberClass = (text: string) => ParameterTypeClass | undefined;

function cppNumberIndex(
  subscript: SyntaxNode,
  text: string,
  classify: NumberClass,
): IndexOperand | undefined {
  const literal = classify(text);
  if (!literal) return;
  const type = literal.typeIdentity ?? literal.base;
  const spelling = type.replaceAll(' ', '.');
  // Retain both facts. 0L is a null pointer constant, but selects a long
  // overload over an int overload when both are present.
  if (literal.nullPointerConstant)
    return { kind: 'literal', value: type === 'int' ? '<zero>' : '<zero>.' + spelling };
  return literal.base === 'double'
    ? cppLiteralIndex(subscript, spelling)
    : { kind: 'literal', value: spelling };
}

function capturesCppLambda(node: SyntaxNode): boolean {
  const captures = node.childForFieldName('captures');
  return (
    captures?.children.some(
      (child) => !child.isExtra && child.type !== '[' && child.type !== ']',
    ) === true
  );
}

function signedCppNumberIndex(
  subscript: SyntaxNode,
  expression: SyntaxNode,
  classify: NumberClass,
): IndexOperand | undefined {
  const operator = expression.childForFieldName('operator')?.text;
  if (operator !== '-' && operator !== '+') return;
  let value = expression.childForFieldName('argument');
  while (value?.type === 'parenthesized_expression' && value.namedChildCount === 1)
    value = value.firstNamedChild;
  if (value?.type === 'number_literal')
    return cppNumberIndex(subscript, operator + value.text, classify);
}

/** Only built-in int addition and subtraction preserve the exact key here.
 * A class can overload either operator and a wider operand can change the result. */
function intOffsetOperand(
  subscript: SyntaxNode,
  expression: SyntaxNode,
  classify: NumberClass,
): IndexOperand | undefined {
  const operator = expression.childForFieldName('operator')?.text;
  if (operator !== '+' && operator !== '-') return;
  const parameters = directFunctionParameters(subscript);
  const isInt = (node: SyntaxNode | null) => {
    if (node?.type === 'number_literal') {
      const shape = classify(node.text);
      return (shape?.typeIdentity ?? shape?.base) === 'int';
    }
    if (node?.type !== 'identifier') return false;
    return parameters?.namedChildren.some((parameter) => {
      const id = parameter.childForFieldName('declarator');
      return (
        id?.type === 'identifier' &&
        id.text === node.text &&
        parameter.childForFieldName('type')?.text === 'int'
      );
    });
  };
  if (isInt(expression.childForFieldName('left')) && isInt(expression.childForFieldName('right')))
    return { kind: 'literal', value: 'int' };
}

export function cppIndexOperand(
  subscript: SyntaxNode,
  classify: NumberClass,
  literalType: (node: SyntaxNode) => string,
): IndexOperand | undefined {
  const operands = subscript
    .childForFieldName('indices')
    ?.namedChildren.filter((child) => !child.isExtra);
  if (operands?.length !== 1) return undefined;
  let operand = operands[0];
  // Two consecutive left brackets cannot introduce a lambda inside a subscript.
  if (operand.type === 'lambda_expression') return { kind: 'rejected' };
  while (operand.type === 'parenthesized_expression' && operand.namedChildCount === 1)
    operand = operand.firstNamedChild;
  switch (operand.type) {
    case 'identifier':
      return { kind: 'binding', value: operand.text };
    case 'binary_expression':
      return intOffsetOperand(subscript, operand, classify);
    case 'unary_expression':
      return signedCppNumberIndex(subscript, operand, classify);
    case 'number_literal':
      return cppNumberIndex(subscript, operand.text, classify);
    case 'null':
    case 'nullptr':
      return cppLiteralIndex(subscript, 'nullptr');
    case 'true':
    case 'false':
      return { kind: 'literal', value: 'bool' };
    case 'char_literal':
      return { kind: 'literal', value: literalType(operand) };
    case 'lambda_expression':
      return {
        kind: 'literal',
        value: capturesCppLambda(operand) ? '<capturing-lambda>' : '<lambda>',
      };
    default: {
      const pointer = stringPointer(operand);
      if (pointer !== undefined) return cppLiteralIndex(subscript, pointer);
      const value = cppExpressionOperand(operand);
      return value === undefined ? undefined : { kind: 'literal', value };
    }
  }
}

const FLOATING = /^(?:(?:long\s+)?double|float)$/;

export interface CppIndexSpecialization {
  readonly collection: string;
  readonly firstType?: string;
  /** A pointer pattern cannot match a declared class, regardless of its template arguments. */
  readonly pointerPattern?: true;
}

const fileSpecializations = new Map<string, CppIndexSpecialization[]>();
const workspaceSpecializations = new WeakMap<
  ScopeResolutionIndexes,
  Map<string, CppIndexSpecialization[]>
>();

function firstTypeName(written: string): string | undefined {
  const first = extractTemplateArguments(written)?.[0];
  // The class template name is enough to distinguish Box<T> from an
  // unrelated class. The same template still needs its arguments checked.
  const head = first?.endsWith('>') ? first.split('<', 1)[0].trim() : first;
  return head && /^\w+$/.test(head) ? head : undefined;
}

export function resetCppIndexSpecializations(filePath: string): void {
  resetCppIndexDeclarations(filePath);
  fileSpecializations.delete(filePath);
}

/** A project can explicitly specialize a standard class template and give it
 * another operator[]. The qualified declaration need not open namespace std. */
export function recordCppIndexSpecialization(node: SyntaxNode | undefined, filePath: string): void {
  if (node?.parent?.type !== 'template_declaration') return;
  const name = node.childForFieldName('name');
  if (!name) return;
  let written = name.text;
  const namespace = node.parent.parent?.parent;
  if (
    namespace?.type === 'namespace_definition' &&
    namespace.childForFieldName('name')?.text === 'std'
  ) {
    written = `std::${written}`;
  }
  const collection = CPP_STANDARD_INDEX_CONTAINER.exec(written)?.[1];
  if (!collection) return;
  const parameters = node.parent.childForFieldName('parameters')?.namedChildren ?? [];
  const first = extractTemplateArguments(written)?.[0];
  const firstType = firstTypeName(written);
  const dependent = parameters.some((p) => p.lastNamedChild?.text === firstType);
  const names = fileSpecializations.get(filePath) ?? [];
  names.push({
    collection,
    firstType: dependent ? undefined : firstType,
    ...(first?.endsWith('*') ? { pointerPattern: true as const } : {}),
  });
  fileSpecializations.set(filePath, names);
}

export function cppIndexSpecializations(filePath: string): readonly CppIndexSpecialization[] {
  return fileSpecializations.get(filePath) ?? [];
}

export function registerCppIndexSpecializations(
  parsed: ParsedFile,
  indexes: ScopeResolutionIndexes,
): void {
  const data = parsed.captureSideChannel as CppCaptureSideChannel | undefined;
  if (data?.indexDeclarations)
    registerCppIndexDeclarations(indexes, parsed.filePath, data.indexDeclarations);
  if (!data?.indexSpecializations) return;
  const names =
    workspaceSpecializations.get(indexes) ?? new Map<string, CppIndexSpecialization[]>();
  for (const spec of data.indexSpecializations) {
    const bucket = names.get(spec.collection) ?? [];
    bucket.push(spec);
    names.set(spec.collection, bucket);
  }
  workspaceSpecializations.set(indexes, names);
}

function mayUseCustomOperator(
  name: string,
  written: string,
  via: Extract<ElementAccessRoute, { kind: 'index' }>,
): boolean {
  const indexes = via.declarationContext?.indexes;
  if (hasCppStdShadow(via)) return true;
  const known = indexes && workspaceSpecializations.get(indexes)?.get(name);
  if (!known) return false;
  const item = firstTypeName(written);
  if (!item || !namesConcreteClass(item, via)) return true;
  // A partial specialization may fix the element while leaving the allocator
  // or mapped type open. A dependent or aliased element remains undecided.
  return known.some(
    ({ firstType, pointerPattern }) =>
      !pointerPattern && (!firstType || item === firstType || !namesConcreteClass(firstType, via)),
  );
}

function namespaceShadowsStd(claim: NameClaimResult, indexes: ScopeResolutionIndexes): boolean {
  const owner = claim.scope;
  if (!owner || !claim.bindings.length) return true;
  return claim.bindings.some(({ def, origin }) => {
    if (def.type !== 'Namespace' || origin !== 'local' || owner.filePath !== def.filePath)
      return true;
    // Namespace bindings may also appear in the file-wide fallback. Only a
    // namespace declared at this lexical level is visible unqualified.
    const owns = (scope: typeof owner) => scope.ownedDefs.some((d) => d.nodeId === def.nodeId);
    if (owns(owner)) return true;
    return indexes.scopeTree.getChildren(owner.id).some((id) => {
      const child = indexes.scopeTree.getScope(id);
      return child?.kind === 'Namespace' && owns(child);
    });
  });
}

function hasCppStdShadow(via: Extract<ElementAccessRoute, { kind: 'index' }>): boolean {
  const indexes = via.declarationContext?.indexes;
  return (
    via.hasDeclaration?.('std', (claim) => !indexes || namespaceShadowsStd(claim, indexes)) === true
  );
}

function namesConcreteClass(
  name: string,
  via: Extract<ElementAccessRoute, { kind: 'index' }>,
): boolean {
  return (
    via.hasDeclaration?.(
      name,
      (claim) =>
        claim.bindings.length > 0 &&
        claim.bindings.every(
          ({ def }) =>
            (def.type === 'Class' || def.type === 'Struct') &&
            def.qualifiedName?.split('.').at(-1) === name,
        ),
    ) === true
  );
}

/** Drop trailing `&` characters and the whitespace before them. A plain scan:
 * the `\s*&+$` regex rescans every whitespace or `&` run quadratically. */
export function stripCppReferences(type: string): string {
  let end = type.length;
  while (end > 0 && type[end - 1] === '&') end--;
  return end === type.length ? type : type.slice(0, end).trimEnd();
}

/** Qualifiers of a template argument participate in key and pointee identity. */
function indexContainer(spelling: string): string {
  const open = spelling.indexOf('<');
  if (open < 0) return stripCppSpecifiers(spelling);
  const end = spelling.lastIndexOf('>') + 1;
  if (end <= open) return spelling;
  return (
    stripCppSpecifiers(spelling.slice(0, open)) +
    spelling.slice(open, end) +
    stripCppSpecifiers(spelling.slice(end))
  );
}

/** Only cv on the object participates in choosing a subscript member.
 * Keep both prefix and suffix qualifiers outside the template arguments. */
function indexObjectSpelling(container: string): string {
  const open = container.indexOf('<');
  const end = container.lastIndexOf('>');
  return open < 0 || end <= open
    ? container
    : container.slice(0, open) + ' ' + container.slice(end + 1);
}

function fundamentalIdentity(type: string): string | undefined {
  if (!CPP_FUNDAMENTAL_POINTEE.test(type)) return;
  // Integer specifiers may be reordered and int is implicit with short/long/signed/unsigned.
  if (!/\b(?:short|long|signed|unsigned)\b/.test(type)) return type;
  const words = type
    .split(/\s+/)
    .filter((word) => word !== 'int' && (word !== 'signed' || type.includes('char')));
  words.sort(compareCodeUnits);
  return words.join(' ') || 'int';
}

type CppIndexRoute = Extract<ElementAccessRoute, { kind: 'index' }>;

function pointerQualification(part: string): number {
  return Number(/\bconst\b/.test(part)) | (Number(/\bvolatile\b/.test(part)) << 1);
}

/** Qualification conversion may add cv at a deeper level only if every
 * intervening target pointer is const. In particular T** cannot become
 * const T**, but it can become const T* const*. */
function hasNestedQualificationMismatch(from: string[], to: string[]): boolean {
  let interveningConst = true;
  for (let i = to.length - 1; i >= 0; i--) {
    const source = pointerQualification(from[i]);
    const target = pointerQualification(to[i]);
    if ((source & ~target) !== 0 || (source !== target && !interveningConst)) return true;
    interveningConst &&= (target & 1) !== 0;
  }
  return false;
}

function knownPointee(base: string, via: CppIndexRoute): string | undefined {
  const type = stripCppSpecifiers(base);
  return fundamentalIdentity(type) ?? (namesConcreteClass(type, via) ? type : undefined);
}

function incompatibleNestedPointers(from: string, to: string, via: CppIndexRoute): boolean {
  const source = from.split('*');
  const target = to.split('*');
  // A template argument or function declarator may itself contain stars.
  if (/[<>()]/.test(from) || /[<>()]/.test(to)) return false;
  if (target.length === 1 && stripCppSpecifiers(to) === 'void')
    return hasNestedQualificationMismatch(source.slice(-1), target);
  const left = knownPointee(source[0], via);
  const right = knownPointee(target[0], via);
  if (!left || !right) return false;
  return (
    source.length !== target.length ||
    left !== right ||
    hasNestedQualificationMismatch(source, target)
  );
}

function incompatiblePointers(key: string, value: string, via: CppIndexRoute): boolean {
  const from = value.slice(0, -1).trimEnd();
  const to = key.slice(0, -1).trimEnd();
  if (from.includes('*') || to.includes('*')) return incompatibleNestedPointers(from, to, via);
  const lhs = stripCppSpecifiers(from);
  const rhs = stripCppSpecifiers(to);
  const target = fundamentalIdentity(rhs);
  // A typedef can carry cv-qualification even when the key spells none.
  if (target === undefined && !namesConcreteClass(rhs, via)) return false;
  if (/\bconst\b/.test(from) && !/\bconst\b/.test(to)) return true;
  if (/\bvolatile\b/.test(from) && !/\bvolatile\b/.test(to)) return true;
  if (rhs === 'void') return false;
  const source = fundamentalIdentity(lhs);
  if (target === undefined)
    return source !== undefined || (lhs !== rhs && cppIndexDeclaration(lhs, via)?.kind === 'class');
  if (source !== undefined) return source !== target;
  // A pointer to a class cannot convert to a pointer to a fundamental type other than void.
  return namesConcreteClass(lhs, via);
}

const STANDARD_STRING_ELEMENT: Readonly<Record<string, string>> = {
  string: 'char',
  wstring: 'wchar_t',
  u8string: 'char8_t',
  u16string: 'char16_t',
  u32string: 'char32_t',
};

function incompatiblePointerKey(
  key: string,
  value: string,
  source: KeyFact,
  via: CppIndexRoute,
): boolean {
  if (value.endsWith('*')) return incompatiblePointers(key, value, via);
  return (
    fundamentalIdentity(value) !== undefined ||
    NON_ARITHMETIC_EXPRESSIONS.has(value) ||
    incompatibleClassPointerSource(source)
  );
}

type KeyFact = ReturnType<typeof cppIndexDeclaration>;

function unavailableImplicitConversion(fact: KeyFact): boolean {
  return fact?.explicitConversionsOnly === true || fact?.conversionAccess !== undefined;
}

function incompatibleClassPointerSource(fact: KeyFact): boolean {
  return (
    nonConvertingClassOrEnum(fact) ||
    fact?.arithmeticConversion === true ||
    unavailableImplicitConversion(fact)
  );
}

function nonConvertingClassOrEnum(fact: KeyFact): boolean {
  return fact?.plain === true || fact?.kind === 'enum' || fact?.kind === 'scoped-enum';
}

function incompatibleStringKey(
  codeUnit: string,
  value: string,
  source: KeyFact,
  via: CppIndexRoute,
): boolean {
  if (value.endsWith('*')) return incompatiblePointers(`const ${codeUnit}*`, value, via);
  return (
    fundamentalIdentity(value) !== undefined ||
    value === '<lambda>' ||
    value === '<capturing-lambda>' ||
    value === '<function>' ||
    incompatibleClassPointerSource(source)
  );
}

function incompatibleArithmeticKey(
  builtin: string,
  value: string,
  sourceFact: KeyFact,
  nullPointer: boolean,
): boolean {
  if (value === '<capturing-lambda>') return true;
  if (value === '<lambda>' || value === '<function>') return builtin !== 'bool';
  if (
    value === '<std-string>' ||
    sourceFact?.plain ||
    unavailableImplicitConversion(sourceFact) ||
    sourceFact?.kind === 'scoped-enum'
  )
    return true;
  return nullPointer || (value.endsWith('*') && builtin !== 'bool');
}

function dependsOnExplicitCondition(key: string, source: KeyFact): boolean {
  if (!source?.conditionalExplicit) return false;
  if (key.endsWith('*')) return !source.pointerConversionsOnly;
  return !source.arithmeticConversion || !fundamentalIdentity(stripCppSpecifiers(key));
}

function incompatibleMapOperand(
  key: string,
  value: string,
  nullPointer: boolean,
  via: CppIndexRoute,
): boolean | undefined {
  if (key === value) return false;
  const sourceFact = cppIndexDeclaration(value, via);
  if (dependsOnExplicitCondition(key, sourceFact)) return undefined;
  if (key.endsWith('*')) return incompatiblePointerKey(key, value, sourceFact, via);
  if (
    nonConvertingClassOrEnum(cppIndexDeclaration(key, via)) &&
    (incompatibleClassPointerSource(sourceFact) ||
      NON_CLASS_KEY_EXPRESSIONS.has(value) ||
      nullPointer ||
      value.endsWith('*') ||
      fundamentalIdentity(value) !== undefined)
  )
    return true;
  const stringKey = /^(?:::)?std::(string|wstring|u8string|u16string|u32string)$/.exec(key);
  if (stringKey)
    return incompatibleStringKey(STANDARD_STRING_ELEMENT[stringKey[1]], value, sourceFact, via);
  const builtin = fundamentalIdentity(stripCppSpecifiers(key));
  if (builtin) return incompatibleArithmeticKey(builtin, value, sourceFact, nullPointer);
  if (
    via.hasDeclaration?.(
      key,
      (claim) =>
        claim.bindings.length > 0 && claim.bindings.every(({ def }) => def.type === 'Enum'),
    )
  ) {
    // Enumerators can convert to integers; the reverse conversion is explicit.
    return (
      value === '<zero>' ||
      value === '<lambda>' ||
      value === '<capturing-lambda>' ||
      nullPointer ||
      value.endsWith('*') ||
      fundamentalIdentity(value) !== undefined
    );
  }
  return false;
}

function cppOperandType(raw: string, via: CppIndexRoute): string | undefined {
  if (raw.startsWith('<zero>.')) return '<zero>';
  if (via.operand?.kind === 'literal' && !raw.startsWith('<')) return raw.replaceAll('.', ' ');
  if (raw.startsWith('<cast>.')) return raw.slice(7).replaceAll('.', ' ');
  if (raw.startsWith('<call>.')) return cppLexicalOperand(raw.slice(7), via, true);
  if (raw.startsWith('<member>.')) {
    const name = raw.slice(9);
    const kind = cppIndexDeclaration(name, via)?.kind;
    return kind === 'enum' || kind === 'scoped-enum' ? name : undefined;
  }
  if (raw === '<std-string>' && hasCppStdShadow(via)) return;
  return raw.startsWith('<string>.') ? `const ${raw.slice('<string>.'.length)}*` : raw;
}

function cppRejectsTypedOperand(
  written: string,
  standard: string | undefined,
  type: string,
  via: CppIndexRoute,
): boolean | undefined {
  const nullPointer = type === 'nullptr' || (type === 'std::nullptr_t' && !hasCppStdShadow(via));
  const pointer = type.endsWith('*') || nullPointer;
  if (standard?.endsWith('map')) {
    const key = typeApplicationArguments(written)?.[0];
    return key !== undefined && incompatibleMapOperand(key, type, nullPointer, via);
  }
  if (written.endsWith('*') || standard) {
    const fact = cppIndexDeclaration(type, via);
    if (fact?.conditionalExplicit && !fact.arithmeticConversion) return undefined;
    return (
      pointer ||
      NON_ARITHMETIC_EXPRESSIONS.has(type) ||
      fact?.plain === true ||
      fact?.pointerConversionsOnly === true ||
      unavailableImplicitConversion(fact) ||
      fact?.kind === 'scoped-enum' ||
      (written.endsWith('*') && FLOATING.test(stripCppSpecifiers(type)))
    );
  }
  const key = cppDeclaredIndexKey(written, via);
  return key !== undefined && incompatibleMapOperand(key, type, nullPointer, via);
}

/** An exact scalar parameter beats conversions. Keep the result unknown
 * for overloads whose object qualifiers or return type cannot be proved. */
export function cppDeclaredIndexResult(container: string, via: CppIndexRoute): string | undefined {
  const name = stripCppReferences(indexContainer(container));
  const object = indexObjectSpelling(container);
  if (!via.operand || /\bvolatile\b/u.test(object) || /[*[\]]/u.test(name)) return;
  const methods = cppIndexSubscripts(name, via);
  if (!methods) return;
  const spelling = via.operand.value;
  const type = spelling.startsWith('<zero>')
    ? (spelling.slice(7) || 'int').replaceAll('.', ' ')
    : cppOperandType(spelling, via);
  const key = type?.endsWith('*') ? type : type && fundamentalIdentity(type);
  if (!key) return;
  // For a mutable object a non-const member wins an otherwise equal
  // match. If it would need an argument conversion while a const member
  // has an exact key, neither candidate wins on both arguments.
  const useConst = /\bconst\b/u.test(object) || methods.every((entry) => entry.isConst);
  const matches = methods.filter((entry) => entry.isConst === useConst && entry.key === key);
  if (matches.length !== 1) return;
  const selected = matches[0];
  const written = selected.result;
  const result = cppIndexValueType(name, indexContainer(written), selected, via);
  if (!result) return;
  // valueSubscript accepts only by-value results. Class lookup needs the
  // unqualified name, but the implicit argument keeps its own cv qualifiers.
  const ctx = via.declarationContext;
  const at = ctx?.useSite.atRange;
  if (at && via.selectedMember) {
    recordCppSubscriptObject(at, indexObjectSpelling(written));
    if (result.cv) recordCppAliasObject(ctx.indexes, at, { cv: result.cv });
  }
  return result.type;
}

export function incompatibleCppKey(
  container: string,
  via: Extract<ElementAccessRoute, { kind: 'index' }>,
): boolean {
  const written = indexContainer(container);
  const standard = CPP_STANDARD_INDEX_CONTAINER.exec(written)?.[1];
  if (standard && mayUseCustomOperator(standard, written, via)) return false;
  if (standard === 'tuple') return true;
  const binding = via.operand ? undefined : via.untypedBinding?.();
  const route = binding?.route ?? via;
  const raw = via.operand?.value ?? (binding && cppLexicalOperand(binding.name, route, false));
  if (!raw) return false;
  const type = cppOperandType(stripCppReferences(raw.trim()), route);
  if (!type) return false;
  const incompatible = cppRejectsTypedOperand(written, standard, type, route);
  if (incompatible === undefined) {
    // A dependent conversion cannot justify a member edge. Leave the
    // receiver unresolved without recording a proven invalid operand.
    via.markMemberlessElement?.();
    return false;
  }
  if (incompatible && binding) route.rejectOperand?.();
  return incompatible;
}

/** Validation can follow a nested standard collection whose inner spelling
 * is not a class. A specialization may supply a different operator[]. */
export function cppIndexValidationElementType(
  type: string,
  via: ElementAccessRoute,
): string | undefined {
  if (via.kind !== 'index') return undefined;
  const written = indexContainer(type);
  if (incompatibleCppKey(written, via)) return via.rejectOperand?.();
  if (written.endsWith('*')) return written.slice(0, -1).trim();
  const declared = cppDeclaredIndexResult(type, via);
  if (declared) return declared;
  if (shadowsCppIndexContainer(written, via)) {
    // An unselected workspace subscript cannot justify a spelling-based
    // member read, even when there is only one matching method name.
    via.markMemberlessElement?.();
    return undefined;
  }
  const collection = CPP_STANDARD_INDEX_CONTAINER.exec(written)?.[1];
  if (!collection || mayUseCustomOperator(collection, written, via)) return undefined;
  const elements = typeApplicationArguments(written);
  return elements?.[collection.endsWith('map') ? 1 : 0];
}
