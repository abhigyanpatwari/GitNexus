import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { syntaxOffsets, withoutTypeComments } from '../../utils/type-parameters.js';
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
  const { masked: text, spelling } = maskRawStrings(argument);
  const code = new Set(syntaxOffsets(text));
  let qualified = false;
  // A preprocessing number includes dots, exponents and suffixes. Keep
  // literal prefixes with their quotes even though their contents are opaque.
  const tokens = /::|->|\.?\d(?:[eEpP][+-]|[\p{XID_Continue}.'])*|\p{XID_Continue}+|\s+|\S/gu;
  for (const { 0: token, index } of text.matchAll(tokens)) {
    // syntaxOffsets hides -> so its > cannot close a template list.
    const arrow = token === '->' && code.has(index - 1);
    if (!arrow && !code.has(index)) {
      yield [spelling.slice(index, index + token.length), false] as const;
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
    /(?:^|[^\p{XID_Continue}])(?:return|co_return|co_yield|throw|co_await|sizeof|not|compl|bitand|and|or|xor)$/u.test(
      before,
    )
  );
}

function literalAffix(text: string, index: number, token: string) {
  if (/["']/.test(text[index - 1])) return true;
  return /["']/.test(text[index + token.length]) && /^(?:u8|[uUL])?R?$/.test(token);
}

// Raw text can contain quotes and comment markers. Locate the opener in
// code, then resume the ordinary scanner after the matching )delimiter".
function nextRawString(text: string, start: number) {
  const opener = /R"([^\s()\\]{0,16})\(/y;
  for (const i of syntaxOffsets(text, start)) {
    if (text[i] !== 'R') continue;
    opener.lastIndex = i;
    const match = opener.exec(text);
    if (!match) continue;
    const closing = ')' + match[1] + '"';
    const end = text.indexOf(closing, opener.lastIndex);
    if (end !== -1) return { quote: i + 1, end: end + closing.length };
  }
}

/** Remove comments outside raw strings. Keep offsets in the masked text
 * aligned with the spelling so a qualified name can retain its literals. */
export function maskRawStrings(text: string) {
  let start = 0;
  let spelling = '';
  let masked = '';
  if (text.includes('R"')) {
    for (let raw = nextRawString(text, start); raw; raw = nextRawString(text, start)) {
      const before = withoutTypeComments(text.slice(start, raw.quote));
      spelling += before + text.slice(raw.quote, raw.end);
      masked += before + '"' + ' '.repeat(raw.end - raw.quote - 2) + '"';
      start = raw.end;
    }
  }
  const tail = withoutTypeComments(text.slice(start));
  return { spelling: spelling + tail, masked: masked + tail };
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
    else if (node.type === 'parenthesized_declarator' || node.type === 'reference_declarator')
      node = node.namedChildren.find((child) => child.type !== 'comment') ?? null;
    else node = node.childForFieldName('declarator');
  }
  return undefined;
}

/** A slot reserves an argument position even when it introduces no name. */
export interface CppParameterSlot {
  readonly name?: string;
  readonly defaultType?: string;
}

export interface CppTemplateFacts {
  readonly parameterKinds?: readonly CppParameterKind[];
  readonly parameterSlots?: readonly CppParameterSlot[];
  /** Preserve token boundaries such as `const Int` and `Outer<unsigned int>::X`. */
  readonly specializationArguments?: string;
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
    slots.push({ name: cppTemplateParameterName(param), defaultType: value?.text });
  }
  return slots;
}
