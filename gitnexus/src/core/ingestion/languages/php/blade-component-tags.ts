/**
 * Laravel's component-tag compiler, ported from illuminate/view v13.45.0
 * (`ComponentTagCompiler::compile`).
 *
 * Blade rewrites `<x-…>` tags before it compiles any directive, wherever they
 * sit: in markup, in directive arguments, in raw PHP, in another tag's
 * attribute. What the rest of the compiler then sees depends on that rewrite,
 * so this port matches tags with Laravel's own grammar, recursive
 * `@class(…)` / `@style(…)` groups included, trying alternatives in the order
 * PCRE does, and runs its four passes in order: slots, self-closing tags,
 * opening tags, closing tags. Each component tag is replaced with text shaped
 * like Laravel's expansion: a `@component(…)` line holding its attributes as
 * data, then `<?php … ?>` blocks.
 */

import { compileAttributeEchos } from './blade-echos.js';
import { isSpace, skipSpaces, trimSpaces } from './pcre-space.js';

const WORD_CHAR_RE = /\w/;
const TAG_NAME_CHAR_RE = /[\w\-:.]/;
const ATTRIBUTE_NAME_CHAR_RE = /[\w\-:.@%]/;
const SLOT_ATTRIBUTE_NAME_CHAR_RE = /[\w\-:.@]/;
/** An unquoted attribute value is `[^'"=<>]+`. */
const UNQUOTED_VALUE_STOP = new Set(["'", '"', '=', '<', '>']);
/** `</x-slot…>` (anything up to `>`), which `compileSlots` turns into `@endslot`. */
const SLOT_CLOSE_RE = /<\/[ \t\n\r\f\v]*x[-:]slot[^>]*>/g;
/** `</x-name>`, which closes a component. */
const CLOSING_TAG_RE = /<\/[ \t\n\r\f\v]*x[-:][\w\-:.]*[ \t\n\r\f\v]*>/g;

/**
 * `</x-slot…>` becomes `@endslot`. The pattern's `[^>]*` runs to the end of the
 * text when no `>` is left, so every later `</x-slot` would rescan it: only the
 * text up to the last `>` is searched, where each match is the same.
 */
const replaceSlotCloses = (s: string): string => {
  const end = s.lastIndexOf('>') + 1;
  return s.slice(0, end).replace(SLOT_CLOSE_RE, ' @endslot') + s.slice(end);
};

const isWordChar = (c: string | undefined): boolean => c !== undefined && WORD_CHAR_RE.test(c);

/** The end of every `(…)` group in `text` (just past its `)`), or -1 for an unbalanced `(`. */
const parenGroupEnds = (text: string): Int32Array => {
  const ends = new Int32Array(text.length).fill(-1);
  const open: number[] = [];
  for (let j = 0; j < text.length; j++) {
    if (text[j] === '(') open.push(j);
    else if (text[j] === ')' && open.length > 0) ends[open.pop() as number] = j + 1;
  }
  return ends;
};

// Attribute expansion can itself contain @class and @style groups. Keep that
// smaller lookup separate from the enclosing template's index.
interface AttributeSource {
  text: string;
  groupEnds?: Int32Array;
}

const balancedGroupEnd = (source: AttributeSource, i: number): number => {
  if (source.text[i] !== '(') return -1;
  source.groupEnds ??= parenGroupEnds(source.text);
  return source.groupEnds[i];
};

/** Ends of an attribute value at `v` (`"[^"]*"|'[^']*'|[^'"=<>]+`), in PCRE's order. */
function* valueEnds(s: string, v: number): Generator<number> {
  const quote = s[v];
  if (quote === '"' || quote === "'") {
    const close = s.indexOf(quote, v + 1);
    if (close !== -1) yield close + 1;
    return;
  }
  let u = v;
  while (u < s.length && !UNQUOTED_VALUE_STOP.has(s[u])) u++;
  for (let end = u; end > v; end--) yield end;
}

/** `@class(…)` / `@style(…)`: the attribute ends at the group's closing parenthesis. */
function* conditionalGroupEnds(source: AttributeSource, i: number): Generator<number> {
  const { text: s } = source;
  for (const group of ['@class', '@style']) {
    if (!s.startsWith(group, i)) continue;
    const end = balancedGroupEnd(source, i + group.length);
    if (end !== -1) yield end;
  }
}

/** `{{ $attributes … }}`: up to the first `}`, which must open the closing `}}`. */
function* attributeBagEnds(s: string, i: number): Generator<number> {
  if (!s.startsWith('{{', i)) return;
  const name = skipSpaces(s, i + 2);
  if (!s.startsWith('$attributes', name)) return;
  const close = s.indexOf('}', name + '$attributes'.length);
  if (close !== -1 && s[close + 1] === '}') yield close + 2;
}

/** `:$name` (not in slots), shortest last. */
function* boundVariableEnds(s: string, i: number): Generator<number> {
  if (s[i] !== ':' || s[i + 1] !== '$') return;
  let j = i + 2;
  while (isWordChar(s[j])) j++;
  for (let end = j; end > i + 2; end--) yield end;
}

/** `name`, or `name=value`, with the name backing off one character at a time. */
function* namedAttributeEnds(s: string, i: number, slot: boolean): Generator<number> {
  const nameChar = slot ? SLOT_ATTRIBUTE_NAME_CHAR_RE : ATTRIBUTE_NAME_CHAR_RE;
  let n = i;
  while (n < s.length && nameChar.test(s[n])) n++;
  for (let nameEnd = n; nameEnd > i; nameEnd--) {
    if (s[nameEnd] === '=') yield* valueEnds(s, nameEnd + 1);
    yield nameEnd;
  }
}

/** Ends of one attribute starting at `i`, in the order PCRE tries the alternatives. */
function* attributeEnds(source: AttributeSource, i: number, slot: boolean): Generator<number> {
  const { text: s } = source;
  yield* conditionalGroupEnds(source, i);
  yield* attributeBagEnds(s, i);
  if (!slot) yield* boundVariableEnds(s, i);
  yield* namedAttributeEnds(s, i, slot);
}

/** One position in the attribute list, with the attributes that may follow it still untried. */
interface AttributeFrame {
  at: number;
  untried: Iterator<number>;
}

/**
 * Where a tag ends: its attributes from `start` (`(?:\s+attribute)*\s*`), then
 * `tail` right after them; the first success in PCRE's order, or -1. Depth-first
 * on an explicit stack, so a tag with thousands of attributes cannot overflow the
 * call stack. `failed` remembers positions with no way to finish, so a position
 * is explored once (callers may share it between calls on the same text).
 */
const matchAttributes = (
  source: AttributeSource,
  start: number,
  slot: boolean,
  tail: (at: number) => number,
  failed: Set<number> = new Set(),
): number => {
  const { text: s } = source;
  const enter = (at: number): AttributeFrame => {
    const k = skipSpaces(s, at);
    return { at, untried: k > at ? attributeEnds(source, k, slot) : [][Symbol.iterator]() };
  };
  if (failed.has(start)) return -1;
  const stack = [enter(start)];
  for (let frame = stack.at(-1); frame; frame = stack.at(-1)) {
    const next = frame.untried.next();
    if (!next.done) {
      if (!failed.has(next.value)) stack.push(enter(next.value));
      continue;
    }
    const matched = tail(skipSpaces(s, frame.at));
    if (matched !== -1) return matched;
    failed.add(frame.at);
    stack.pop();
  }
  return -1;
};

/** Index of a tag's name, just past `<\s*x-` (or `x:`), or -1. */
const tagNameStart = (s: string, i: number): number => {
  if (s[i] !== '<') return -1;
  const x = skipSpaces(s, i + 1);
  return s[x] === 'x' && (s[x + 1] === '-' || s[x + 1] === ':') ? x + 2 : -1;
};

const tagNameEnd = (s: string, n: number): number => {
  let e = n;
  while (e < s.length && TAG_NAME_CHAR_RE.test(s[e])) e++;
  return e;
};

/** `(?<![\/=\-])>`: a `>` not right after `/`, `=` or `-`. */
const openingEnd =
  (s: string) =>
  (at: number): number =>
    s[at] === '>' && !'/=-'.includes(s[at - 1]) ? at + 1 : -1;

/** What a slot tag names itself with: `<x-slot:inline name="n" :name="$b">`. */
interface SlotNames {
  inline: string;
  name: string;
  bound: string;
}

interface TagMatch {
  end: number;
  name: string;
  attributes: string;
  slot?: SlotNames;
}

const selfClosingTag = (source: AttributeSource, i: number): TagMatch | null => {
  const { text: s } = source;
  const n = tagNameStart(s, i);
  if (n === -1) return null;
  const e = tagNameEnd(s, n);
  const tail = (at: number): number => (s.startsWith('/>', at) ? at + 2 : -1);
  // `\s*` before the attributes is greedy; giving back one space lets the first `\s+attribute`
  // match. Giving back more cannot match anything else, so it is never tried.
  const k = skipSpaces(s, e);
  for (const a of k > e ? [k, k - 1] : [k]) {
    const end = matchAttributes(source, a, false, tail);
    if (end !== -1) return { end, name: s.slice(n, e), attributes: s.slice(a, end - 2) };
  }
  return null;
};

const openingTag = (source: AttributeSource, i: number): TagMatch | null => {
  const { text: s } = source;
  const n = tagNameStart(s, i);
  if (n === -1) return null;
  const e = tagNameEnd(s, n);
  const end = matchAttributes(source, e, false, openingEnd(s));
  return end === -1 ? null : { end, name: s.slice(n, e), attributes: s.slice(e, end - 1) };
};

/**
 * Ends of an optional `<lead>\w+(?:-\w+)*` at `p`, in PCRE's order: a slot's
 * `:inlineName` (lead `:`), and each `-word` after the first word (lead `-`).
 * Longest first: every length of the last word, then of the one before it, and
 * so on down to `p` itself.
 */
function* leadWordEnds(s: string, p: number, lead: string): Generator<number> {
  const words: { lead: number; end: number }[] = [];
  for (let at = p, l = lead; s[at] === l && isWordChar(s[at + 1]); l = '-') {
    let end = at + 1;
    while (isWordChar(s[end])) end++;
    words.push({ lead: at, end });
    at = end;
  }
  const last = words.at(-1);
  if (last) yield last.end;
  for (const word of words.reverse()) {
    for (let e = word.end - 1; e > word.lead + 1; e--) yield e;
    yield word.lead;
  }
  if (!last) yield p;
}

/** End of the `"[^"]+"` or `'[^']+'` value at `v`, or -1 when no such quoted value starts there. */
const quotedValueEnd = (s: string, v: number): number => {
  const quote = s[v];
  if (quote !== '"' && quote !== "'") return -1;
  const close = s.indexOf(quote, v + 1);
  return close > v + 1 ? close + 1 : -1;
};

/** Ends of the optional `\s+<prefix>("[^"]+"|'[^']+'|[^\s>]+)` of a slot at `p`. */
function* slotNameEnds(s: string, p: number, prefix: string): Generator<number> {
  const k = skipSpaces(s, p);
  if (k > p && s.startsWith(prefix, k)) {
    const v = k + prefix.length;
    const quoted = quotedValueEnd(s, v);
    if (quoted !== -1) yield quoted;
    let u = v;
    while (u < s.length && !isSpace(s[u]) && s[u] !== '>') u++;
    for (let e = u; e > v; e--) yield e;
  }
  yield p;
}

/**
 * The ends `[a, b, c]` of a slot's inline name, `name=` and `:name=` parts, in
 * the order PCRE backtracks through them.
 */
function* slotPartEnds(s: string, n: number): Generator<[number, number, number]> {
  for (const a of leadWordEnds(s, n + 4, ':')) {
    for (const b of slotNameEnds(s, a, 'name=')) {
      for (const c of slotNameEnds(s, b, ':name=')) yield [a, b, c];
    }
  }
}

const slotTag = (source: AttributeSource, i: number): TagMatch | null => {
  const { text: s } = source;
  const n = tagNameStart(s, i);
  if (n === -1 || !s.startsWith('slot', n)) return null;
  const failed = new Set<number>();
  for (const [a, b, c] of slotPartEnds(s, n)) {
    const end = matchAttributes(source, c, true, openingEnd(s), failed);
    if (end === -1) continue;
    const slot = {
      inline: s.slice(n + 5, a),
      name: b > a ? s.slice(skipSpaces(s, a) + 'name='.length, b) : '',
      bound: c > b ? s.slice(skipSpaces(s, b) + ':name='.length, c) : '',
    };
    return { end, name: 'slot', attributes: s.slice(c, end - 1), slot };
  }
  return null;
};

/** `preg_replace_callback` with a tag matcher: leftmost matches, left to right. */
const replaceTags = (
  s: string,
  match: (source: AttributeSource, i: number) => TagMatch | null,
  replace: (m: TagMatch) => string,
): string => {
  let out = '';
  let last = 0;
  let i = s.indexOf('<');
  const source = { text: s };
  while (i !== -1) {
    const m = match(source, i);
    if (m) {
      out += s.slice(last, i) + replace(m);
      last = m.end;
      i = s.indexOf('<', m.end);
    } else {
      i = s.indexOf('<', i + 1);
    }
  }
  return out + s.slice(last);
};

/** Laravel's attribute pattern in `getAttributesFromAttributeString`. */
const ATTRIBUTE_PAIR_RE = /([\w\-:.@%]+)(?:=("[^"]+"|'[^']+'|[^ \t\n\r\f\v>]+))?/g;
/**
 * `@class(…)` or `@style(…)` rewritten as the bound attribute Laravel makes of
 * it, double quotes in the group turned into single ones. Laravel makes one
 * pass for `@class` and another for `@style`, so a `@style` inside a `@class`
 * group is rewritten by the second.
 */
const bindConditionalGroups = (attributes: string, directive: 'class' | 'style'): string => {
  const source = { text: attributes };
  const marker = `@${directive}`;
  const helper = directive === 'class' ? 'toCssClasses' : 'toCssStyles';
  let out = '';
  let i = 0;
  for (let at = attributes.indexOf(marker); at !== -1; at = attributes.indexOf(marker, at + 1)) {
    if (at < i || attributes[at + marker.length] !== '(') continue;
    const end = balancedGroupEnd(source, at + marker.length);
    if (end === -1) continue;
    const group = attributes.slice(at + marker.length, end).replaceAll('"', "'");
    out += String.raw`${attributes.slice(i, at)}:${directive}="\Illuminate\Support\Arr::${helper}${group}"`;
    i = end;
  }
  return out + attributes.slice(i);
};

/** Where `$attributes` ends for a bag opened at `open`, or -1 when none starts there. */
const bagNameEnd = (attributes: string, open: number): number => {
  if (open > 0 && !isSpace(attributes[open - 1])) return -1;
  const name = skipSpaces(attributes, open + 2);
  return attributes.startsWith('$attributes', name) ? name + '$attributes'.length : -1;
};

/**
 * `{{ $attributes … }}` rewritten as the bound attribute Laravel makes of it:
 * Laravel's `\{\{\s*\$attributes(?:[^}]+?)?\s*\}\}`, which can only end at the
 * first `}` after `$attributes`. Found with `indexOf` (the next `}` is looked up
 * once per stretch of text) because the pattern itself backtracks quadratically.
 */
const bindAttributeBags = (attributes: string): string => {
  let out = '';
  let last = 0;
  let brace = -1;
  for (
    let open = attributes.indexOf('{{');
    open !== -1;
    open = attributes.indexOf('{{', open + 1)
  ) {
    const from = open < last ? -1 : bagNameEnd(attributes, open);
    if (from === -1) continue;
    if (brace < from) brace = attributes.indexOf('}', from);
    if (brace === -1) break;
    if (attributes[brace + 1] !== '}') continue;
    out += `${attributes.slice(last, open)} bind:attributes="${trimSpaces(attributes.slice(open + 2, brace))}"`;
    last = brace + 2;
  }
  return out + attributes.slice(last);
};

/** A tag's attributes as Laravel parses them: name to PHP expression, and which names were bound. */
interface TagAttributes {
  values: Map<string, string>;
  bound: Set<string>;
}

const stripQuotes = (value: string): string =>
  value.startsWith('"') || value.startsWith("'") ? value.slice(1, -1) : value;

/** One `name=value` pair of the prepared attribute string, as `getAttributesFromAttributeString` takes it. */
const addAttribute = (into: TagAttributes, rawName: string, rawValue: string | undefined): void => {
  const isBound = rawValue === undefined || rawName.startsWith('bind:');
  const value = stripQuotes(rawValue ?? 'true');
  let name = rawName.startsWith('bind:') ? rawName.slice(5) : rawName;
  if (isBound) into.bound.add(name);
  if (name.startsWith('::')) name = name.slice(1);
  into.values.set(name, isBound ? value : `'${compileAttributeEchos(value)}'`);
};

/**
 * `getAttributesFromAttributeString`: quotes escaped outside PHP blocks, a
 * bound `:name="expr"` as the bare expression, a repeated name keeping its
 * first position and its last value. Laravel's passes run in its order, and
 * their whitespace is PCRE's `\s`. `into` adds to the attributes of the same
 * tag (Laravel's `array_merge`, and one `boundAttributes` per tag).
 */
const parseAttributes = (attributeString: string, existing?: TagAttributes): TagAttributes => {
  const into = existing ?? { values: new Map<string, string>(), bound: new Set<string>() };
  const shortSyntax = attributeString.replaceAll(/[ \t\n\r\f\v]:\$(\w+)/g, ' :$1="$$$1"');
  const grouped = bindConditionalGroups(
    bindConditionalGroups(bindAttributeBags(shortSyntax), 'class'),
    'style',
  );
  const prepared = grouped.replaceAll(/(^|[ \t\n\r\f\v]):(?!:)([\w\-:.@]+)=/g, '$1bind:$2=');
  for (const [, rawName, rawValue] of prepared.matchAll(ATTRIBUTE_PAIR_RE)) {
    addAttribute(into, rawName, rawValue);
  }
  return into;
};

/** The part of a PHP numeric string before its exponent: `1`, `1.`, `1.5` or `.5`, signed. */
const MANTISSA_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
/** The part after the `e` or `E`. */
const EXPONENT_RE = /^[+-]?\d+$/;

/**
 * PHP's `is_numeric`, for the strings a tag attribute can hold. The whitespace
 * it allows around the number (space, `\t`, `\n`, `\r`, `\v`, `\f`) is PCRE's
 * ASCII `\s`, so `trimSpaces` strips exactly that.
 */
const isNumeric = (value: string): boolean => {
  const [mantissa, exponent, ...rest] = trimSpaces(value).split(/[eE]/);
  return (
    rest.length === 0 &&
    MANTISSA_RE.test(mantissa) &&
    (exponent === undefined || EXPONENT_RE.test(exponent))
  );
};

/**
 * `attributesToString`: `'name' => value` pairs, a bound value that is not
 * `true` or a number wrapped in `sanitizeComponentAttribute()` unless
 * `escapeBound` is off (a component's data keeps it bare).
 */
const attributesToString = ({ values, bound }: TagAttributes, escapeBound: boolean): string =>
  [...values]
    .map(([name, value]) => {
      const sanitize = escapeBound && bound.has(name) && value !== 'true' && !isNumeric(value);
      const shown = sanitize
        ? String.raw`\Illuminate\View\Compilers\BladeCompiler::sanitizeComponentAttribute(${value})`
        : value;
      return `'${name}' => ${shown}`;
    })
    .join(',');

/** PHP's `?:` on a string: empty and `"0"` are falsy. */
const orElse = (value: string, other: string): string =>
  value !== '' && value !== '0' ? value : other;

const lowerFirst = (word: string): string => word.charAt(0).toLowerCase() + word.slice(1);

/** `Str::camel` for a slot's inline name. */
const camel = (name: string): string =>
  lowerFirst(
    name
      .split(/[-_ ]+/)
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join(''),
  );

/** PHP's `!empty()` on a string. */
const isSet = (value: string): boolean => value !== '' && value !== '0';

/** The slot's name as PHP source: quoted when it was given as a string, else an expression. */
const slotName = ({ inline, name, bound }: SlotNames): string => {
  const given = orElse(stripQuotes(orElse(inline, orElse(name, bound))), "'slot'");
  const named = isSet(inline) && given.includes('-') ? camel(given) : given;
  return isSet(inline) || isSet(name) ? `'${named}'` : named;
};

/**
 * What `compileSlots` makes of an opening slot tag: ` @slot(name, null, [attributes]) `,
 * in inline HTML, where the statement compiler still reads it.
 */
const slotExpansion = (names: SlotNames, attributeString: string): string => {
  const attributes = parseAttributes(attributeString);
  // An inline name given beside a `name` or `:name` makes that one an attribute.
  if (isSet(names.inline) && isSet(names.name)) parseAttributes(`name=${names.name}`, attributes);
  else if (isSet(names.inline) && isSet(names.bound)) {
    parseAttributes(`:name=${names.bound}`, attributes);
  }
  return ` @slot(${slotName(names)}, null, [${attributesToString(attributes, true)}]) `;
};

/**
 * What `componentString` emits for a tag, as far as the rest of the compiler
 * can tell: a `@component(…)` line holding the attributes as the component's
 * data (inline HTML, where later passes and the statement compiler still see
 * them), then PHP blocks, the last of which repeats them (a quote left open in
 * one swallows what follows, whether it sits in the data or in the PHP).
 */
const componentExpansion = (name: string, attributeString: string): string => {
  const attributes = parseAttributes(attributeString);
  return (
    String.raw`##BEGIN-COMPONENT-CLASS##@component('Illuminate\View\AnonymousComponent', '${name}', ` +
    `['view' => 'components.${name}','data' => [${attributesToString(attributes, false)}]])\n` +
    '<?php if (isset($attributes) && $attributes instanceof Illuminate\\View\\ComponentAttributeBag): ?>\n' +
    '<?php $attributes = $attributes->except(\\Illuminate\\View\\AnonymousComponent::ignoredParameterNames()); ?>\n' +
    '<?php endif; ?>\n' +
    `<?php $component->withAttributes([${attributesToString(attributes, true)}]); ?>`
  );
};

/**
 * The template after Blade's component-tag pass, and the name of every
 * component tag it compiled, in compile order (self-closing tags, then
 * opening tags).
 */
export const compileComponentTags = (text: string): { text: string; components: string[] } => {
  const components: string[] = [];
  let s = replaceTags(text, slotTag, (m) => slotExpansion(m.slot as SlotNames, m.attributes));
  s = replaceSlotCloses(s);
  s = replaceTags(s, selfClosingTag, (m) => {
    components.push(m.name);
    return `${componentExpansion(m.name, m.attributes)}\n@endComponentClass##END-COMPONENT-CLASS##`;
  });
  s = replaceTags(s, openingTag, (m) => {
    components.push(m.name);
    return componentExpansion(m.name, m.attributes);
  });
  s = s.replace(CLOSING_TAG_RE, ' @endComponentClass##END-COMPONENT-CLASS##');
  return { text: s, components };
};
