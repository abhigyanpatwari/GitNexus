import {
  parameterDelimiters,
  syntaxOffsets,
  ungroupedOffsets,
  withoutTypeComments,
} from '../../utils/type-parameters.js';
import type { CaptureMatch, ParsedImport, ParsedTypeBinding, TypeRef } from 'gitnexus-shared';

/**
 * Interpret a C++ import capture into a ParsedImport.
 *
 * Header includes become wildcard file imports. Namespace using captures
 * are resolved separately against exact namespace members and their lexical
 * declaration positions by populateCppUsingBindings.
 *
 * Angle `#include <...>` sets `isSystem`. The resolver searches header
 * paths for that form and does not use the basename index.
 */
export function interpretCppImport(captures: CaptureMatch): ParsedImport | null {
  // Namespace using facts are linked by populateCppUsingBindings. They are
  // not file imports: suffix-matching a namespace against a header is wrong.
  if (
    captures['@import.using-decl'] !== undefined ||
    captures['@import.using-namespace'] !== undefined
  )
    return null;
  const source = captures['@import.source']?.text;
  if (source === undefined) return null;

  const isSystem = captures['@import.system'] !== undefined;
  const kind = captures['@import.kind']?.text;

  if (kind === 'named') {
    // Compatibility for synthetic named-import captures without a using marker.
    const importedName = captures['@import.name']?.text;
    if (importedName === undefined) return null;
    return { kind: 'named', targetRaw: source, localName: importedName, importedName };
  }

  // #include — wildcard file import
  return { kind: 'wildcard', targetRaw: source, isSystem };
}

/** Placeholder type specifiers: the declared type is deduced, never named. */
export const CPP_PLACEHOLDER_TYPES: ReadonlySet<string> = new Set(['auto', 'decltype(auto)']);

export const CPP_STANDARD_INDEX_CONTAINER =
  /^(?:::\s*)?std\s*::\s*(vector|deque|array|span|map|unordered_map|tuple)\s*</;

// Keep the entire qualifier, including any leading ::, for namespace lookup.
const STANDARD_FACTORY =
  /^([^<]+)::\s*((?:make_)?optional|shared_ptr|unique_ptr|(?:make_shared|make_unique|allocate_shared)(?:_for_overwrite)?)\s*</;

// Use the same spelling for detection, namespace lookup and argument parsing.
// Comments may contain angle brackets of their own.
export function cppStandardFactory(spelling: string) {
  if (!spelling.includes('<')) return;
  const text = withoutTypeComments(spelling);
  const match = STANDARD_FACTORY.exec(text);
  if (match) return { namespace: match[1].replace(/\s/g, ''), name: match[2], text };
}

/** The class of the object that a standard factory or constructor returns. */
export function cppStandardWrapper(
  factory: NonNullable<ReturnType<typeof cppStandardFactory>>,
  element: string,
) {
  const made = /^(?:make|allocate)_([a-z]+)/.exec(factory.name)?.[1];
  if (!made) return factory.text.trimEnd();
  const wrapper = made === 'optional' ? made : `${made}_ptr`;
  return `${factory.namespace}::${wrapper}<${element}>`;
}

// The delimiter scanner skips grouped expressions such as (2 > 1).
// It counts group depth, so also reject mismatched brackets in broken code.
function matchingGroups(text: string) {
  const stack: string[] = [];
  for (const i of syntaxOffsets(text)) {
    const ch = text[i];
    if (ch === '(') stack.push(')');
    else if (ch === '[') stack.push(']');
    else if (ch === '{') stack.push('}');
    else if ((ch === ')' || ch === ']' || ch === '}') && stack.pop() !== ch) return false;
  }
  return stack.length === 0;
}

/** The class that "->" reaches, or that a subscript reaches if the factory makes an array. */
export function cppStandardFactoryElement(
  spelling: string,
  isStandard: (name: string) => boolean,
  isIndexed = false,
) {
  const factory = cppStandardFactory(spelling);
  if (!factory || !isStandard(factory.namespace)) return;
  const text = factory.text.trimEnd();
  let start = text.indexOf('<') + 1;
  let element: string | undefined;
  for (const end of parameterDelimiters(text, start)) {
    const argument = text.slice(start, end).trim();
    if (!argument || !matchingGroups(argument)) return;
    element ??= argument;
    if (text[end] === '>') {
      if (end !== text.length - 1 || element.endsWith(']') !== isIndexed) return;
      const object = isIndexed ? element.slice(0, element.lastIndexOf('[')).trimEnd() : element;
      return /[*&\]]$/.test(object) ? undefined : object;
    }
    start = end + 1;
  }
}

// Extraction can expose a provisional element type. The qualified call
// spelling survives for finalization, where namespace bindings are visible.
function cppBindingTypeName(type: string, source: TypeRef['source']) {
  if (source !== 'constructor-inferred') return normalizeCppTypeName(type);
  const element = cppStandardFactoryElement(type, (ns) => ns === 'std' || ns === '::std');
  if (element) return normalizeCppTypeName(element, { preserveGlobal: true });
  // Without its "::", ::make would be looked up in the enclosing namespaces first.
  const preserveGlobal = type.startsWith('::') && cppQualifiedTail(type) === type.slice(2).trim();
  return normalizeCppTypeName(type, { preserveGlobal });
}

function cppFieldSpelling(type: string, effectiveType: string): string | undefined {
  if (type === effectiveType) return undefined;
  // Specializations still use the bare lookup name. Indexing must also know
  // whether the written owner was std::vector or a project-defined vector.
  return CPP_STANDARD_INDEX_CONTAINER.test('std::' + effectiveType) ? type : effectiveType;
}

/** A qualified lookalike need not return any of its template arguments from operator[]. */
export function isCppIndexContainerLookalike(type: string): boolean {
  if (!type.includes('::') || !type.includes('<') || CPP_STANDARD_INDEX_CONTAINER.test(type)) {
    return false;
  }
  const tail = cppQualifiedTail(type);
  return tail !== type && CPP_STANDARD_INDEX_CONTAINER.test('std::' + tail);
}

/**
 * Interpret a C++ type-binding capture into a ParsedTypeBinding.
 *
 * Source classification (strongest → weakest):
 *   - `'parameter-annotation'` — function parameter type
 *   - `'annotation'`          — explicit type declaration (`User user;`)
 *   - `'assignment-inferred'` — typed init (`User user = ...`)
 *   - `'constructor'`         — constructor call (`auto u = User(...)` / `User{}`)
 *   - `'return'`              — function return type
 *   - `'field'`               — class field type
 *   - `'alias'`               — `auto x = existingVar`
 */
export function interpretCppTypeBinding(captures: CaptureMatch): ParsedTypeBinding | null {
  const name = captures['@type-binding.name']?.text;
  const type = captures['@type-binding.type']?.text;
  if (name === undefined || type === undefined) return null;
  // `auto` names no type: the deduced type is whatever the initializer yields,
  // which the specific rules (constructor, alias, member access, qualified
  // callee) capture directly. What reaches here as `auto` is a leftover —
  // `auto n = 5;`, `[](auto v)` — and binding it records the literal type name
  // `auto`, which types nothing and hides the variable from every other route.
  if (CPP_PLACEHOLDER_TYPES.has(type.trim())) return null;

  let source: TypeRef['source'] = 'annotation';

  if (captures['@type-binding.parameter'] !== undefined) {
    source = 'parameter-annotation';
  } else if (captures['@type-binding.constructor'] !== undefined) {
    source = 'constructor-inferred';
  } else if (captures['@type-binding.return'] !== undefined) {
    source = 'return-annotation';
  } else if (captures['@type-binding.field'] !== undefined) {
    // Field types are structurally equivalent to annotations — the type
    // is explicitly written, not inferred.
    source = 'annotation';
  } else if (captures['@type-binding.member-access'] !== undefined) {
    // auto addr = user.address — the type is inferred from the member access.
    // Synthesize a dotted rawName ("receiver.field") so compound-receiver
    // can resolve the chain: look up receiver's class, then field's type.
    const receiver = captures['@type-binding.member-access-receiver']?.text;
    if (receiver !== undefined) {
      return { boundName: name, rawTypeName: `${receiver}.${type}`, source: 'assignment-inferred' };
    }
    source = 'assignment-inferred';
  } else if (captures['@type-binding.alias'] !== undefined) {
    // auto alias = existingVar — the type is inferred from the RHS variable.
    source = 'assignment-inferred';
  } else if (captures['@type-binding.assignment'] !== undefined) {
    source = 'assignment-inferred';
  } else if (captures['@type-binding.annotation'] !== undefined) {
    source = 'annotation';
  }

  // A member field's type is captured AS WRITTEN, qualifier and all
  // (`ns::Repo<User>`), because the query matches the outer
  // `qualified_identifier` — one depth-agnostic pattern per declarator shape
  // instead of one per qualifier depth.
  //
  // A NON-GENERIC qualified member (`a::Config cfg;`) keeps its qualifier, like
  // a qualified local or parameter: the resolver matches the qualifier against
  // the candidate's namespace (`ScopeResolver.resolveQualifiedTypeSpellings`).
  // Its tail bound the NEAREST `Config` — inside a `namespace b` that declares
  // one, `cfg.m()` reached `b::Config::m`, a confident wrong edge.
  //
  // A GENERIC qualified member is still reduced to its tail, here, because the
  // template-argument match that picks a specialization (`Repo<User>` over the
  // primary `Repo<T>`) keys on the bare base name; the qualified route is
  // argument-blind and would refuse wherever a specialization exists. See the
  // "Field type, QUALIFIED" block in query.ts. That keeps the tail hazard for
  // generic members, and only for them.
  const effectiveType =
    captures['@type-binding.field'] !== undefined && type.includes('<')
      ? cppQualifiedTail(type)
      : type;
  // For other fields the reduced spelling is also the as-written one.
  // `collectTypeBindings` derives `TypeRef.declaredSpelling` from
  // `@type-binding.type` whenever that text differs from `rawTypeName`, and it
  // now does for every qualified member. `declaredSpelling` exists to keep a
  // CONTAINER distinguishable from a class of the same name after capture
  // reduced it; a qualifier is not a container — `ns::Address` and `Address`
  // have the identical member set — so recording one here would answer
  // "container, as written" for a plain member and hand `elementTypeOf` a
  // spelling it never sees for the bare form.
  const declaredSpelling =
    captures['@type-binding.declared-spelling']?.text ??
    cppPointerSpelling(captures, effectiveType, name) ??
    cppFieldSpelling(type, effectiveType);
  const rawTypeName = cppBindingTypeName(effectiveType, source);
  const spelling =
    declaredSpelling === undefined ? calleeSpelling(effectiveType, source) : { declaredSpelling };
  return { boundName: name, rawTypeName, source, ...spelling };
}

/** The extractor keeps "::app::make" for a lookup from the global namespace.
 * A standard factory keeps its spelling, which names the wrapper. */
function calleeSpelling(type: string, source: TypeRef['source']) {
  if (source !== 'constructor-inferred' || cppStandardFactory(type)) return;
  return { spellsCallee: true as const };
}

/**
 * The tail of a `::`-qualified type spelling — `a::b::Repo<User>` → `Repo<User>`,
 * `ns::Address` → `Address`, an unqualified spelling unchanged.
 *
 * Only TOP-LEVEL separators count, so a qualified TYPE ARGUMENT survives:
 * `std::vector<std::string>` reduces to `vector<std::string>`, not to `string`.
 * That is the same string the old per-depth rules produced by capturing the
 * inner node, so the reduction is textual where it used to be structural and
 * the result is identical for every depth they covered.
 */
function cppQualifiedTail(text: string): string {
  let angleDepth = 0;
  let lastSeparator = -1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '<') angleDepth++;
    else if (ch === '>') {
      if (angleDepth > 0) angleDepth--;
    } else if (angleDepth === 0 && ch === ':' && text[i + 1] === ':') {
      lastSeparator = i;
      i++;
    }
  }
  if (lastSeparator === -1) return text;
  const tail = text.slice(lastSeparator + 2).trim();
  // A spelling that ends in `::` has no tail to reduce to. Cannot arise from a
  // parsed `qualified_identifier`, but returning an empty type name would make
  // the binding claim a type of `""`, so the written spelling is kept instead.
  return tail.length === 0 ? text : tail;
}

/** Anchors whose capture spans a whole declaration, so the declarator — and
 *  with it the pointer — is inside the captured text. */
const CPP_WHOLE_DECLARATION_ANCHORS = [
  '@type-binding.parameter',
  '@type-binding.annotation',
  '@type-binding.assignment',
] as const;

export const CPP_FUNDAMENTAL_POINTEE =
  /^(?:(?:signed|unsigned|short|long|char|wchar_t|char8_t|char16_t|char32_t|int|bool|float|double|void)(?:\s+|$))+$/;

/** Unambiguous value expressions in a template argument list. */
export const CPP_VALUE_ARGUMENT_PREFIX =
  /^(?:[\d(+\-&!~*.[]|(?:u8|[LUu])?R?['"]|(?:true|false|nullptr|sizeof|alignof|noexcept)(?!\p{XID_Continue}))/u;

const squeezeWhitespace = (text: string): string => text.replace(/\s+/g, '');

/**
 * `User* repos` — the written spelling, when tree-sitter-cpp hangs the pointer
 * off the DECLARATOR rather than the type.
 *
 * `@type-binding.type` is a bare `User` there, so the binding records `User` and
 * nothing downstream can tell `repos[0]` (pointer subscript, element `User`)
 * from `grid[0]` on a class with `operator[]` (element: whatever the operator
 * returns). The index step needs that distinction and declines without it, so
 * the pointer is reconstructed here — at the capture layer, from the anchor,
 * which spans the whole declaration.
 *
 * Match exactly `<type> * <name>` after removing whitespace and cv-qualifiers.
 * The result preserves pointee qualifiers in `const T*` and `T const*`.
 * Double pointers, arrays, references and function pointers still decline.
 */
function cppPointerSpelling(
  captures: CaptureMatch,
  typeText: string,
  nameText: string,
): string | undefined {
  // The target below always contains a literal `*`, so an anchor whose text has
  // none can never equal it. Testing that FIRST is the whole optimisation: this
  // runs on every C++ type binding and the overwhelming majority declare no
  // pointer, so the squeezes (three `replace` passes over the declaration, the
  // type and the name) are skipped entirely for them. `target` is built lazily
  // on the first star-bearing anchor for the same reason.
  let target: string | undefined;
  for (const anchor of CPP_WHOLE_DECLARATION_ANCHORS) {
    const text = captures[anchor]?.text;
    if (text === undefined || !text.includes('*')) continue;
    if (target === undefined) {
      const type = squeezeWhitespace(typeText.replace(/\b(?:const|volatile)\b/g, ''));
      const name = squeezeWhitespace(nameText);
      if (type.length === 0 || name.length === 0) return undefined;
      target = `${type}*${name}`;
    }
    // Keep the cv-qualification of the pointee as operand evidence. A
    // const char* key cannot act as an offset into another built-in pointer.
    const declaration = text.replace(/\b(?:const|volatile)\b/g, '');
    if (squeezeWhitespace(declaration) === target) {
      // Only qualifiers before the star qualify the pointee.
      return `${text.slice(0, text.lastIndexOf('*')).trim()}*`;
    }
  }
  return undefined;
}

/** Declaration specifiers that carry no type identity. Held in ONE place so
 *  every consumer agrees on the keyword list — the resolver's element-type
 *  hook strips exactly the same set before deciding whether a spelling is a
 *  pointer, and a silently diverging copy there would make the two disagree
 *  about what `const T*` is. */
// A Unicode identifier can contain a complete specifier next to a
// non-ASCII letter, as in constÉ or βconst.
const CPP_SPECIFIER_RE =
  /(?<!\p{XID_Continue})(?:const|volatile|restrict|static|extern|inline|mutable|constexpr|consteval)(?!\p{XID_Continue})/gu;

/** Remove C++ declaration specifiers from `text` and trim the result. */
export function stripCppSpecifiers(text: string): string {
  return text.replace(CPP_SPECIFIER_RE, '').trim();
}

/**
 * Normalize a C++ type name: strip pointer/array/reference syntax,
 * qualifiers, while preserving template arguments for specialization-aware
 * receiver binding (`List<User>` vs `List<Order>`).
 *
 * Keeping template arguments here allows receiver-bound fallback to match
 * specialization-specific class defs first; non-template behavior is preserved
 * by base-name fallback in resolveClassBindingForName.
 */
export function normalizeCppTypeName(
  text: string,
  options?: { readonly preserveGlobal?: boolean },
): string {
  if (!text.includes('<')) {
    let t = stripCppSpecifiers(text);
    // References can bind pointers, e.g. T*& and T* const&&.
    while (t.endsWith('*') || t.endsWith('&')) t = t.slice(0, -1).trim();
    while (t.startsWith('*')) t = t.slice(1).trim();
    // Strip array brackets
    t = stripArrayBounds(t).trim();
    // Strip struct/union/enum/class prefixes
    t = t.replace(/^(struct|union|enum|class)\s+/, '');
    return options?.preserveGlobal ? t : t.replace(/^::/, '');
  }

  const cleaned = cleanTemplateSpelling(text);
  if (cleaned === undefined) return stripCppSpecifiers(text);
  let t = cleaned;
  while (t.endsWith('*') || t.endsWith('&')) t = t.slice(0, -1).trim();
  while (t.startsWith('*')) t = t.slice(1).trim();
  t = t.replace(/^(struct|union|enum|class)\s+/, '');
  return options?.preserveGlobal ? t : t.replace(/^::/, '').trim();
}

/** Pointers, references and cv-qualifiers leave a type's members unchanged.
 * An array does not have the members of its element. */
export function stripCppTypeDecoration(type: string): string | undefined {
  if (type.trimEnd().endsWith(']')) return;
  const name = normalizeCppTypeName(type, { preserveGlobal: true });
  return name === type ? undefined : name;
}

function cleanTemplateSpelling(text: string): string | undefined {
  // Template-bearing spelling (`const S<const int*>&`, `Arr<int[4]>[2]`,
  // `const Outer<const int*>::Inner*`): strip specifiers and array bounds ONLY
  // outside `<...>` blocks so inner cv/array tokens survive for specialization
  // selection while nested `::Inner` member-type suffixes are preserved (#1896).
  const rebuilt: string[] = [];
  let depth = 0;
  let segStart = 0;
  for (const i of ungroupedOffsets(text)) {
    const ch = text[i];
    if (ch === '<') {
      if (depth === 0) {
        rebuilt.push(cleanOuterTypeSegment(text.slice(segStart, i)));
        segStart = i;
      }
      depth++;
    } else if (ch === '>' && depth > 0) {
      depth--;
      if (depth === 0) {
        rebuilt.push(text.slice(segStart, i + 1).trim());
        segStart = i + 1;
      }
    }
  }
  if (depth !== 0) return undefined;
  rebuilt.push(cleanOuterTypeSegment(text.slice(segStart)));
  return rebuilt.join('').trim();
}

function cleanOuterTypeSegment(segment: string): string {
  return stripArrayBounds(segment.replace(CPP_SPECIFIER_RE, ''));
}

// Scan once even if malformed type text contains many unmatched opening brackets.
// A bound ends at the first closing bracket on the same line.
function stripArrayBounds(text: string): string {
  if (!text.includes('[')) return text;
  const parts: string[] = [];
  let start = 0;
  let open = -1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '[' && open < 0) open = i;
    else if (ch === ']' && open >= 0) {
      parts.push(text.slice(start, open));
      start = i + 1;
      open = -1;
    } else if (ch === '\r' || ch === '\n' || ch === '\u2028' || ch === '\u2029') {
      open = -1;
    }
  }
  parts.push(text.slice(start));
  return parts.join('');
}
