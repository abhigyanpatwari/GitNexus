import type { SourcePosition, SymbolDefinition } from 'gitnexus-shared';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import {
  parameterDelimiters,
  syntaxOffsets,
  ungroupedOffsets,
  withoutTypeComments,
} from '../../utils/type-parameters.js';
import { combineCppCv, cppMethodQualifiers, type CppImplicitObject } from './implicit-object.js';
import type { CppReturnGuard } from './constraint-extractor.js';
import type { CppParameterKind } from './integer-literal.js';

export function isCppMemberTemplate(template: SyntaxNode): boolean {
  if (template.type !== 'template_declaration') return false;
  let owner = template.parent;
  while (owner?.type.startsWith('preproc_')) owner = owner.parent;
  return owner?.type === 'field_declaration_list';
}

// Parameter types retain only the outer name of Box<T>. Inspect the argument
// tokens separately so that neither Token nor a qualified q::T stands for T.
export function mentionsBaseParameter(argument: string, name: string) {
  if (!argument.includes(name)) return false;
  for (const [token, bindable] of cppTemplateTokens(argument)) {
    if (bindable && token === name) return true;
  }
  return false;
}

// Unknown or incomplete parameter metadata cannot rule out deduction.
export function cppHasDeductionSource(
  def: SymbolDefinition,
  name: string | undefined,
  arity: number,
) {
  if (arity === 0 || !name) return false;
  const params = def.parameterTypeClasses;
  if (!params || params.length < arity) return true;
  return params
    .slice(0, arity)
    .some(
      (p) =>
        p.indirection === 'unknown' ||
        p.pointeeKind ||
        p.base === name ||
        p.templateArguments?.some((arg) => mentionsBaseParameter(arg, name)) ||
        (p.typeIdentity && mentionsBaseParameter(p.typeIdentity, name)),
    );
}

/** Templates that differ only in a concrete return type make every call
 * ambiguous, so R f(T) and int f(T) can be paired without resolving R.
 * Return the type only when it depends on one of the parameters. */
export function cppDependentReturnType(
  type: string | undefined,
  names: Iterable<string | undefined> = [],
) {
  if (!type) return;
  for (const name of names) if (name && mentionsBaseParameter(type, name)) return type;
}

/** Retain literal spelling in signatures, but only rebind unqualified names in code. */
export function* cppTemplateTokens(argument: string) {
  const text = withoutTypeComments(argument);
  const code = new Set(syntaxOffsets(text));
  let qualified = false;
  // A preprocessing number includes dots, exponents and suffixes. Keep
  // literal prefixes with their quotes even though their contents are opaque.
  const tokens = /::|->|\.?\d(?:[eEpP][+-]|[\p{XID_Continue}.'])*|\p{XID_Continue}+|\s+|\S/gu;
  for (const { 0: token, index } of text.matchAll(tokens)) {
    // syntaxOffsets hides -> so its > cannot close a template list.
    const arrow = token === '->' && code.has(index - 1);
    if (!arrow && !code.has(index)) {
      yield [token, false] as const;
      continue;
    }
    if (!token.trim()) continue;
    yield [token, !qualified && !literalAffix(text, index, token)] as const;
    if (qualified && token === 'template') continue;
    qualified = token === '::' || token === '.' || (arrow && !lambdaReturnArrow(text, code, index));
  }
}

// Skip an entire parameter list, attribute or generic lambda template list.
// Comparisons inside parentheses or subscripts cannot close the template.
function lambdaGroupStart(text: string, code: ReadonlySet<number>, end: number) {
  let groups = 0;
  let angles = 0;
  for (let i = end; i >= 0; i--) {
    if (!code.has(i)) continue;
    const ch = text[i];
    if (')]'.includes(ch)) groups++;
    else if ('(['.includes(ch)) groups--;
    else if (!groups && ch === '>') angles++;
    else if (!groups && ch === '<') angles--;
    if (groups < 0) return -1;
    if (!groups && !angles) return i;
  }
  return -1;
}

// A subscript follows an expression, whereas a capture list starts one.
function lambdaReturnArrow(text: string, code: ReadonlySet<number>, arrow: number) {
  let i = arrow;
  while (i > 0) {
    i--;
    if (!code.has(i)) continue;
    if ('([{};.'.includes(text[i])) return false;
    if (!')]>'.includes(text[i])) continue;
    const end = i;
    i = lambdaGroupStart(text, code, end);
    if (i < 0) return false;
    if (text[i] !== '[') continue;
    // Front and back attributes can both intervene before the arrow.
    const inside = text.slice(i + 1, end).trim();
    if (inside.startsWith('[') && inside.endsWith(']')) continue;
    return lambdaCanStart(text.slice(0, i).trimEnd(), text, code, arrow);
  }
  return false;
}

// Only a type can stand between a return arrow and the lambda body. An operator
// there belongs to an expression, as in items<A>[i]->m + X{}.
function reachesLambdaBody(text: string, code: ReadonlySet<number>, start: number) {
  let groups = 0;
  let pointer = false;
  const tokens = /::|\p{XID_Continue}+|\S/gu;
  tokens.lastIndex = start;
  for (const { 0: token, index } of text.matchAll(tokens)) {
    if (!code.has(index)) continue;
    if ('(<['.includes(token)) groups++;
    else if (')>]'.includes(token)) {
      if (--groups < 0) return false;
    } else if (groups) continue;
    else if (token === '{' || token === 'requires') return true;
    else if (/^(?:[^\p{XID_Continue}*&]|and|or|xor|bitand|bitor|not_eq)$/u.test(token))
      return false;
    // Nothing but cv can follow the * or & of a type. A name makes it a product.
    else if (pointer && !/^(?:[*&]|const|volatile)$/.test(token)) return false;
    pointer ||= token === '*' || token === '&';
  }
  return false;
}

function lambdaCanStart(prefix: string, text: string, code: ReadonlySet<number>, arrow: number) {
  // A comparison or shift can precede a lambda. A template-id can also
  // precede a subscript (items<T>[i]->m), but then there is no lambda body.
  if (prefix.endsWith('>')) return reachesLambdaBody(text, code, arrow + 2);
  // ++[]() -> T& starts with a prefix operator. In p++[0]->T the same
  // token follows an expression and the brackets are a subscript.
  const before = /(?:\+\+|--)$/.test(prefix) ? prefix.slice(0, -2).trimEnd() : prefix;
  return (
    !before ||
    /[(<{=,:?;!~+*/%&|^-]$/.test(before) ||
    /(?:^|[^\p{XID_Continue}])(?:return|co_return|co_yield|throw|co_await|sizeof|not|not_eq|compl|bitand|bitor|and|and_eq|or|or_eq|xor|xor_eq)$/u.test(
      before,
    )
  );
}

function literalAffix(text: string, index: number, token: string) {
  if (/["']/.test(text[index - 1])) return true;
  return /["']/.test(text[index + token.length]) && /^(?:u8|[uUL])?R?$/.test(token);
}

// A non-type parameter may itself have a parameter list or an array bound.
// Follow just the declarator so a name inside either cannot become a binding.
export function cppTemplateParameterName(param: SyntaxNode): string | undefined {
  if (param.type === 'template_template_parameter_declaration') {
    const inner = param.lastNamedChild;
    return inner ? cppTemplateParameterName(inner) : undefined;
  }
  if (param.type.endsWith('type_parameter_declaration')) {
    return param.type === 'optional_type_parameter_declaration'
      ? param.childForFieldName('name')?.text
      : param.namedChildren.find((c) => c.type === 'type_identifier')?.text;
  }
  let node = param.childForFieldName('declarator');
  while (node) {
    if (node.type === 'identifier' || node.type === 'type_identifier') return node.text;
    if (node.type === 'qualified_identifier') node = node.childForFieldName('name');
    else if (
      node.type === 'parenthesized_declarator' ||
      node.type === 'reference_declarator' ||
      node.type === 'variadic_declarator'
    )
      node = node.namedChildren.find((child) => child.type !== 'comment') ?? null;
    else node = node.childForFieldName('declarator');
  }
  return undefined;
}

/** A slot reserves an argument position even when it introduces no name. */
export interface CppParameterSlot {
  readonly name?: string;
  readonly defaultType?: string;
  /** The earlier declaration that supplies the default. Its names are looked
   * up there, even if the completed class sees a nearer declaration. */
  readonly defaultPosition?: SourcePosition;
  /** Set for one analysis if that declaration is in another file. */
  readonly defaultOwner?: SymbolDefinition;
  readonly pack?: true;
}

// No parameter can be called auto. An argument for a placeholder function
// parameter is the only source for the template slot it invents.
export const CPP_INVENTED_SLOT = 'auto';

export function isCppParameterPack(param: SyntaxNode): boolean {
  const slot =
    param.type === 'template_template_parameter_declaration' ? param.lastNamedChild : param;
  return (
    slot?.type === 'variadic_type_parameter_declaration' ||
    slot?.type === 'variadic_parameter_declaration'
  );
}

export interface CppTemplateFacts {
  readonly parameterKinds?: readonly CppParameterKind[];
  readonly parameterSlots?: readonly CppParameterSlot[];
  /** Preserve token boundaries such as `const Int` and `Outer<unsigned int>::X`. */
  readonly specializationArguments?: string;
  /** What the body of an auto function returns, written like a declared type. */
  readonly deducedReturn?: string;
  /** What enable_if in the return type requires of the template arguments. */
  readonly returnGuard?: CppReturnGuard;
}

const MAKE_FUNCTION = /^(?:::\s*)?std\s*::\s*make_(unique|shared|optional)\s*</;

/** A type as its declaration writes it. Behind a pointer, the qualifiers
 * belong to the pointee. */
interface ValueType {
  readonly name: string;
  readonly cv: CppImplicitObject['cv'];
  readonly pointers: string;
  readonly ref: string;
}

/** The names that a declarator introduces and the pointers or reference in front of them. */
function declaredNames(declarator: SyntaxNode | null) {
  let node = declarator;
  let pointers = '';
  let ref = '';
  // The declared type is not the type of an array or of a part in auto [a, b].
  let isPart = false;
  while (node && node.type !== 'identifier') {
    if (node.type === 'structured_binding_declarator')
      return { names: node.namedChildren.map((name) => name.text), pointers, ref, isPart: true };
    if (node.type.endsWith('pointer_declarator')) pointers += '*';
    else if (node.type.endsWith('reference_declarator')) ref = node.child(0)?.text ?? '';
    else if (node.type === 'array_declarator') isPart = true;
    node = node.childForFieldName('declarator') ?? node.namedChild(0);
  }
  return { names: node ? [node.text] : [], pointers, ref, isPart };
}

const LOCAL_DECLARATION = /^(?:(?:optional_)?parameter_)?declaration$/;
// In "auto& f(T value)" the parameters are inside of two declarators.
const LOCAL_LIST =
  /^(?:condition_clause|init_statement|parameter_list|(?:function|pointer|reference)_declarator)$/;

/** The names that a block, loop, condition, catch clause or function introduces. */
function localDeclarators(scope: SyntaxNode): SyntaxNode[] {
  const own = scope.type === 'for_range_loop' ? scope.childrenForFieldName('declarator') : [];
  const nested = scope.namedChildren.flatMap((node) => {
    if (LOCAL_LIST.test(node.type)) return localDeclarators(node);
    return LOCAL_DECLARATION.test(node.type) ? node.childrenForFieldName('declarator') : [];
  });
  return [...own, ...nested];
}

/** The nearest declarator of the name that is in scope where it is used. */
function visibleLocal(use: SyntaxNode): SyntaxNode | undefined {
  for (let scope = use.parent; scope; scope = scope.parent) {
    const locals = localDeclarators(scope).filter(
      (node) => node.endIndex <= use.startIndex && declaredNames(node).names.includes(use.text),
    );
    if (locals.length) return locals.at(-1);
    if (scope.type === 'function_definition') return;
  }
}

const CLASS_PATH = /^(?:identifier|qualified_identifier|template_function)$/;

const CAST = /^(?:static|dynamic|reinterpret|const)_cast\s*</;

/** The type that static_cast<const T*>(p) names. */
function castType(callee: SyntaxNode): ValueType | undefined {
  const written = callee.descendantsOfType('type_descriptor')[0];
  const type = written?.childForFieldName('type');
  if (!type) return;
  const { pointers, ref } = declaredNames(written.childForFieldName('declarator'));
  return { name: type.text, cv: cppMethodQualifiers(written).cv, pointers, ref };
}

/** The type of an expression that names it. Any other call can return anything. */
function constructedType(value: SyntaxNode): ValueType | undefined {
  const named = (name?: string, pointers = ''): ValueType | undefined =>
    name ? { name, cv: 'none', pointers, ref: '' } : undefined;
  const type = value.childForFieldName('type')?.text;
  if (value.type === 'compound_literal_expression') return named(type);
  if (value.type === 'new_expression') return named(type, '*');
  const callee = value.childForFieldName('function');
  if (CAST.test(callee?.text ?? '')) return castType(callee);
  const made = MAKE_FUNCTION.exec(callee?.text ?? '')?.[1];
  // Ref<T>(p) can also call a function, which the lookup of a class does not find.
  if (!made) return named(callee && CLASS_PATH.test(callee.type) ? callee.text : undefined);
  // The arguments after the first are the types of the constructor arguments.
  const [args] = callee?.descendantsOfType('template_argument_list') ?? [];
  const element = args?.namedChildren.find((arg) => arg.type !== 'comment')?.text;
  return named(element && `std::${made === 'optional' ? made : made + '_ptr'}<${element}>`);
}

function valueType(value: SyntaxNode): ValueType | undefined {
  if (value.type !== 'identifier') return constructedType(value);
  // Every step moves to an earlier declaration, so this ends.
  const local = visibleLocal(value);
  return local?.parent
    ? declaredType(local.parent, local, local.childForFieldName('value'))
    : undefined;
}

/** The type of a variable, or of what a function returns. A placeholder takes
 * it from the value. */
function declaredType(
  declaration: SyntaxNode,
  declarator: SyntaxNode | null,
  value: SyntaxNode | null | undefined,
): ValueType | undefined {
  const type = declaration.childForFieldName('type');
  const { pointers, ref, isPart } = declaredNames(declarator);
  if (!type || isPart) return;
  let { cv } = cppMethodQualifiers(declaration);
  // A constexpr variable is const, but a constexpr pointer or reference can
  // name anything.
  const isConstexpr = declaration.namedChildren.some((part) => part.text === 'constexpr');
  if (isConstexpr && !pointers && !ref && declaration.type === 'declaration')
    cv = combineCppCv(cv, 'const');
  if (type.type !== 'placeholder_type_specifier') return { name: type.text, cv, pointers, ref };

  const source = value ? valueType(value) : undefined;
  // decltype(auto) has exactly the declared type of the name it returns.
  if (!source || type.text !== 'auto') return source;
  if (pointers && !source.pointers) return;
  // A copy loses the qualifiers of the value itself, but not those of a pointee.
  const kept = ref || source.pointers ? source.cv : 'none';
  return {
    name: source.name,
    cv: pointers === source.pointers ? combineCppCv(kept, cv) : kept,
    pointers: source.pointers,
    // A named variable is an lvalue, so auto&& refers to it like auto&.
    ref: ref && value?.type === 'identifier' ? '&' : ref,
  };
}

/** The type after `->`, which can also be a placeholder. */
function trailingReturnType(fn: SyntaxNode) {
  let node = fn.childForFieldName('declarator');
  while (node && node.type !== 'function_declarator')
    node = node.childForFieldName('declarator') ?? node.namedChild(0);
  const trailing = node?.namedChildren.find((child) => child.type === 'trailing_return_type');
  return trailing?.namedChildren.find((child) => child.type === 'type_descriptor');
}

const NESTED_FUNCTION = new Set(['lambda_expression', 'function_definition']);
const RETURN_CONTEXT = [
  'return_statement',
  'if_statement',
  'preproc_if',
  'preproc_ifdef',
  ...NESTED_FUNCTION,
];

/** The values that a function returns itself. An instantiation keeps only some
 * of the branches of "if constexpr" and a build only some of those of "#if",
 * but both keep every other return. */
function returnedValues(body: SyntaxNode): (SyntaxNode | null)[] {
  const possible: (SyntaxNode | null)[] = [];
  let nestedEnd = 0;
  let optionalEnd = 0;
  // The nodes are in source order, so one pass knows what encloses a return.
  for (const node of body.descendantsOfType(RETURN_CONTEXT)) {
    if (node.startIndex < nestedEnd) continue;
    if (NESTED_FUNCTION.has(node.type)) nestedEnd = node.endIndex;
    else if (node.type !== 'return_statement') {
      const isOptional =
        node.type !== 'if_statement' || node.children.some((part) => part.type === 'constexpr');
      if (isOptional) optionalEnd = Math.max(optionalEnd, node.endIndex);
    } else if (node.startIndex < optionalEnd) possible.push(node.namedChild(0));
    // All returns of an instantiation have the same type, so one is enough.
    else return [node.namedChild(0)];
  }
  return possible;
}

const TYPE_DECLARATION = ['class', 'struct', 'union', 'enum']
  .map((key) => key + '_specifier')
  .concat('alias_declaration', 'type_definition', 'using_declaration');

/** The caller cannot look up a type that the body declares itself. */
function isLocalType(body: SyntaxNode, type: string): boolean {
  const words = new Set(type.match(/\w+/g));
  return body.descendantsOfType(TYPE_DECLARATION).some((node) => {
    // "struct Item x;" only mentions the type.
    if (node.type.endsWith('_specifier') && !node.childForFieldName('body')) return false;
    const names = node.childForFieldName('name') ?? node.childForFieldName('declarator') ?? node;
    return words.has(names.text.match(/\w+/g)?.at(-1) ?? '');
  });
}

/** Read the return type of an auto function template from its own returns. */
export function cppDeducedReturn(fn: SyntaxNode): string | undefined {
  const body = fn.childForFieldName('body');
  const written = trailingReturnType(fn) ?? fn;
  if (!body || written.childForFieldName('type')?.type !== 'placeholder_type_specifier') return;
  const declarator = written.childForFieldName('declarator');
  const types = returnedValues(body).map((value) => {
    const type = declaredType(written, declarator, value);
    return type && (type.cv === 'none' ? '' : type.cv + ' ') + type.name + type.pointers + type.ref;
  });
  const [type] = types;
  return type && types.every((other) => other === type) && !isLocalType(body, type)
    ? type
    : undefined;
}

// Whitespace removal can turn a qualifier and a name into one identifier.
export function mayContainCppCv(text: string) {
  return text.includes('const') || text.includes('volatile');
}

// The shared declaration reader can omit α or read éT as T. Keep the
// parser's slots for those names, just as for nested declarators.
export function cppParameterSlots(
  params: readonly SyntaxNode[],
  all = false,
): CppParameterSlot[] | undefined {
  if (
    !all &&
    !params.some(
      (p) =>
        ((p.type === 'parameter_declaration' || p.type === 'optional_parameter_declaration') &&
          p.childForFieldName('declarator')?.type !== 'identifier') ||
        /\P{ASCII}/u.test(cppTemplateParameterName(p) ?? ''),
    )
  )
    return;
  const slots: CppParameterSlot[] = [];
  for (const param of params) {
    if (param.type === 'comment') continue;
    const value =
      param.childForFieldName('default_type') ?? param.childForFieldName('default_value');
    slots.push({
      name: cppTemplateParameterName(param),
      defaultType: value?.text,
      ...(isCppParameterPack(param) && { pack: true as const }),
    });
  }
  return slots;
}

function aliasArgumentTokens(spelling: string, start: number): string {
  if (!spelling.includes('<', start)) return spelling;
  // Reserve the last '>' for the alias. Nested template-ids have
  // matching closers. Unpaired '<' tokens (including a shift) belong
  // to a value expression such as count < Limit<T>::value.
  const opens: number[] = [];
  for (const i of ungroupedOffsets(spelling, start)) {
    if (i === spelling.length - 1) break;
    if (spelling[i] === '<') opens.push(i);
    else if (spelling[i] === '>') opens.pop();
  }
  if (!opens.length) return spelling;
  const tokens = spelling.split('');
  for (const i of opens) tokens[i] = ' ';
  return tokens.join('');
}

export function aliasArgumentCount(
  spelling: string,
  angle: number,
  accepts: (argument: string, position: number, comparison: boolean) => boolean,
): number | undefined {
  // Only count top-level arguments. A comparison inside parentheses
  // cannot open or close a template argument list.
  let count = 0;
  let start = angle + 1;
  const tokens = aliasArgumentTokens(spelling, start);
  for (const end of parameterDelimiters(tokens, start)) {
    const last = spelling[end] === '>';
    const argument = withoutTypeComments(spelling.slice(start, end)).trim();
    if (argument) {
      const comparison =
        tokens !== spelling && tokens.slice(start, end) !== spelling.slice(start, end);
      if (!accepts(argument, count, comparison)) return;
      count++;
    } else if (count || !last) return;
    if (last) return end === spelling.length - 1 ? count : undefined;
    start = end + 1;
  }
}

/** O<int>::I becomes O::I. */
export function cppPathWithoutArguments(path: string): string {
  if (!path.includes('<')) return path;
  let depth = 0;
  let written = '';
  for (const i of ungroupedOffsets(path)) {
    if (path[i] === '<') depth++;
    else if (path[i] === '>') depth--;
    else if (depth === 0) written += path[i];
  }
  return written;
}

/** An empty list has no arguments. A malformed one is null. */
export function baseArguments(spelling: string) {
  const args: string[] = [];
  const count = aliasArgumentCount(spelling, spelling.indexOf('<'), (arg) => {
    args.push(arg);
    return true;
  });
  return count === undefined ? null : args;
}

/** A pack takes the rest of the list. Nothing written can reach a later slot. */
export function cppSlotArguments(
  facts: CppTemplateFacts | undefined,
  args: readonly string[],
): readonly string[] {
  const pack = facts?.parameterSlots?.findIndex((slot) => slot.pack) ?? -1;
  return pack < 0 ? args : args.slice(0, pack + 1);
}

export type CppArgumentCategory = 'type' | 'value' | 'template';
/** Read a name at the call, or where the given template was declared. */
export type CppCategoryOf = (
  spelling: string,
  declaredBy?: SymbolDefinition,
) => CppArgumentCategory | undefined;

// The suffix is conventional for types such as std::size_t, never for concepts.
const VALUE_TYPE_NAME = /(?:\bauto|_t)$/;

// The name before a parameter can be its type or a concept, as in
// "template<Color C>" and "template<Integral T>". Concepts are not indexed.
function takesValue(kind: CppParameterKind, def: SymbolDefinition, categoryOf: CppCategoryOf) {
  if (typeof kind !== 'object') return kind !== 'type';
  const { typeName } = kind;
  return (
    VALUE_TYPE_NAME.test(typeName) ||
    !!def.typeParameters?.some((p) => p.name === typeName) ||
    categoryOf(typeName, def) === 'type'
  );
}

function argumentFits(
  arg: string,
  kind: CppParameterKind | undefined,
  def: SymbolDefinition,
  categoryOf: CppCategoryOf,
) {
  const category = kind && categoryOf(arg);
  if (!category) return true;
  // Inside Box its bare name denotes the current instance as well.
  if (kind === 'type') return category !== 'value';
  // Only a template template parameter has no declared type.
  if (typeof kind === 'object' && !kind.typeName) return category === 'template';
  return category === 'value' || !takesValue(kind, def, categoryOf);
}

/** Check an explicit list against the declared slots. Every slot it leaves
 * open needs a default or a function argument to deduce it from. */
export function cppAcceptsTemplateArguments(
  def: SymbolDefinition,
  facts: CppTemplateFacts | undefined,
  args: readonly string[] | undefined,
  arity: number | undefined,
  categoryOf: CppCategoryOf,
): boolean {
  const slots: readonly CppParameterSlot[] = facts?.parameterSlots ?? def.typeParameters ?? [];
  // A written list, even an empty one, excludes ordinary functions.
  if (!slots.length) return args === undefined;
  const supplied = args ?? [];
  const filled = cppSlotArguments(facts, supplied).length;
  if (filled > slots.length) return false;
  const kinds = facts?.parameterKinds;
  if (
    !supplied.every((arg, i) =>
      argumentFits(arg, kinds?.[Math.min(i, filled - 1)], def, categoryOf),
    )
  )
    return false;
  if (arity === undefined) return true;
  return slots.slice(filled).every(
    ({ name, defaultType, pack }) =>
      pack ||
      defaultType ||
      // An earlier declaration can supply the default.
      def.typeParameters?.some((p) => p.name === name && p.defaultType) ||
      cppHasDeductionSource(def, name, arity),
  );
}
