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

const isSpace = (c: string | undefined): boolean =>
  c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f' || c === '\v';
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

const skipSpaces = (s: string, i: number): number => {
  let j = i;
  while (isSpace(s[j])) j++;
  return j;
};

const isWordChar = (c: string | undefined): boolean => c !== undefined && WORD_CHAR_RE.test(c);

/** End of the balanced `(…)` group at `i`: `\((?:(?>[^()]+)|(?-1))*\)`; -1 when unbalanced. */
const balancedGroupEnd = (s: string, i: number): number => {
  if (s[i] !== '(') return -1;
  let depth = 0;
  for (let j = i; j < s.length; j++) {
    if (s[j] === '(') depth++;
    else if (s[j] === ')' && --depth === 0) return j + 1;
  }
  return -1;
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

/** Ends of one attribute starting at `i`, in the order PCRE tries the alternatives. */
function* attributeEnds(s: string, i: number, slot: boolean): Generator<number> {
  for (const group of ['@class', '@style']) {
    if (s.startsWith(group, i)) {
      const end = balancedGroupEnd(s, i + group.length);
      if (end !== -1) yield end;
    }
  }
  // `{{ $attributes … }}`: up to the first `}`, which must open the closing `}}`.
  if (s.startsWith('{{', i)) {
    const name = skipSpaces(s, i + 2);
    if (s.startsWith('$attributes', name)) {
      const close = s.indexOf('}', name + '$attributes'.length);
      if (close !== -1 && s[close + 1] === '}') yield close + 2;
    }
  }
  // `:$name` (not in slots).
  if (!slot && s[i] === ':' && s[i + 1] === '$') {
    let j = i + 2;
    while (isWordChar(s[j])) j++;
    for (let end = j; end > i + 2; end--) yield end;
  }
  const nameChar = slot ? SLOT_ATTRIBUTE_NAME_CHAR_RE : ATTRIBUTE_NAME_CHAR_RE;
  let n = i;
  while (n < s.length && nameChar.test(s[n])) n++;
  for (let nameEnd = n; nameEnd > i; nameEnd--) {
    if (s[nameEnd] === '=') yield* valueEnds(s, nameEnd + 1);
    yield nameEnd;
  }
}

/**
 * Where a tag ends: its attributes from `start` (`(?:\s+attribute)*\s*`), then
 * `tail` right after them; the first success in PCRE's order, or -1.
 */
const matchAttributes = (
  s: string,
  start: number,
  slot: boolean,
  tail: (at: number) => number,
): number => {
  const failed = new Set<number>();
  const from = (p: number): number => {
    if (failed.has(p)) return -1;
    const k = skipSpaces(s, p);
    if (k > p) {
      for (const end of attributeEnds(s, k, slot)) {
        const matched = from(end);
        if (matched !== -1) return matched;
      }
    }
    const matched = tail(skipSpaces(s, p));
    if (matched === -1) failed.add(p);
    return matched;
  };
  return from(start);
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

interface TagMatch {
  end: number;
  name: string;
  attributes: string;
}

const selfClosingTag = (s: string, i: number): TagMatch | null => {
  const n = tagNameStart(s, i);
  if (n === -1) return null;
  const e = tagNameEnd(s, n);
  const tail = (at: number): number => (s.startsWith('/>', at) ? at + 2 : -1);
  // `\s*` before the attributes is greedy; giving it back lets the first `\s+attribute` match.
  for (let a = skipSpaces(s, e); a >= e; a--) {
    const end = matchAttributes(s, a, false, tail);
    if (end !== -1) return { end, name: s.slice(n, e), attributes: s.slice(a, end - 2) };
  }
  return null;
};

const openingTag = (s: string, i: number): TagMatch | null => {
  const n = tagNameStart(s, i);
  if (n === -1) return null;
  const e = tagNameEnd(s, n);
  const end = matchAttributes(s, e, false, openingEnd(s));
  return end === -1 ? null : { end, name: s.slice(n, e), attributes: s.slice(e, end - 1) };
};

/**
 * Ends of an optional `<lead>\w+(?:-\w+)*` at `p`, in PCRE's order: a slot's
 * `:inlineName` (lead `:`), and each `-word` after the first word (lead `-`).
 */
function* leadWordEnds(s: string, p: number, lead: string): Generator<number> {
  if (s[p] === lead && isWordChar(s[p + 1])) {
    let w = p + 1;
    while (isWordChar(s[w])) w++;
    for (let e = w; e > p + 1; e--) yield* leadWordEnds(s, e, '-');
  }
  yield p;
}

/** Ends of the optional `\s+<prefix>("[^"]+"|'[^']+'|[^\s>]+)` of a slot at `p`. */
function* slotNameEnds(s: string, p: number, prefix: string): Generator<number> {
  const k = skipSpaces(s, p);
  if (k > p && s.startsWith(prefix, k)) {
    const v = k + prefix.length;
    const quote = s[v];
    if (quote === '"' || quote === "'") {
      const close = s.indexOf(quote, v + 1);
      if (close > v + 1) yield close + 1;
    }
    let u = v;
    while (u < s.length && !isSpace(s[u]) && s[u] !== '>') u++;
    for (let e = u; e > v; e--) yield e;
  }
  yield p;
}

const slotTag = (s: string, i: number): TagMatch | null => {
  const n = tagNameStart(s, i);
  if (n === -1 || !s.startsWith('slot', n)) return null;
  for (const a of leadWordEnds(s, n + 4, ':')) {
    for (const b of slotNameEnds(s, a, 'name=')) {
      for (const c of slotNameEnds(s, b, ':name=')) {
        const end = matchAttributes(s, c, true, openingEnd(s));
        if (end !== -1) return { end, name: 'slot', attributes: '' };
      }
    }
  }
  return null;
};

/** `preg_replace_callback` with a tag matcher: leftmost matches, left to right. */
const replaceTags = (
  s: string,
  match: (s: string, i: number) => TagMatch | null,
  replace: (m: TagMatch) => string,
): string => {
  let out = '';
  let last = 0;
  let i = s.indexOf('<');
  while (i !== -1) {
    const m = match(s, i);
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
const ATTRIBUTE_PAIR_RE = /([\w\-:.@%]+)(?:=("[^"]+"|'[^']+'|[^\s>]+))?/g;
/** Opens a PHP block inside an attribute value. */
const PHP_OPEN_RE = /<\?(?:php\b|=)/g;

/** `'` escaped outside PHP blocks, as `escapeSingleQuotesOutsideOfPhpBlocks` does. */
const escapeQuotesOutsidePhp = (value: string): string => {
  let out = '';
  let last = 0;
  for (const match of value.matchAll(PHP_OPEN_RE)) {
    if (match.index < last) continue;
    out += value.slice(last, match.index).replaceAll("'", "\\'");
    const close = value.indexOf('?>', match.index);
    last = close === -1 ? value.length : close + 2;
    out += value.slice(match.index, last);
  }
  return out + value.slice(last).replaceAll("'", "\\'");
};

/** `@class(…)` / `@style(…)` rewritten as the bound attribute Laravel makes of it. */
const bindConditionalGroups = (attributes: string): string => {
  let out = '';
  let i = 0;
  for (const match of attributes.matchAll(/@(class|style)(?=\()/g)) {
    if (match.index < i) continue;
    const end = balancedGroupEnd(attributes, match.index + match[0].length);
    if (end === -1) continue;
    const helper = match[1] === 'class' ? 'toCssClasses' : 'toCssStyles';
    const group = attributes.slice(match.index + match[0].length, end);
    out += `${attributes.slice(i, match.index)}bind:${match[1]}="\\Illuminate\\Support\\Arr::${helper}${group}"`;
    i = end;
  }
  return out + attributes.slice(i);
};

/**
 * A tag's attributes as `attributesToString` renders them for an anonymous
 * component (all of them are its data): `'name' => 'value'` with quotes
 * escaped outside PHP blocks, a bound `:name="expr"` as the bare expression.
 */
const renderAttributes = (attributeString: string): string => {
  const prepared = bindConditionalGroups(attributeString)
    .replaceAll(/(^|\s):\$(\w+)/g, '$1bind:$2="$$$2"')
    .replaceAll(
      /\{\{\s*\$attributes(?:[^}]+?)?\s*\}\}/g,
      (bag) => ` bind:attributes="${bag.slice(2, -2).trim()}"`,
    )
    .replaceAll(/(^|\s):(?!:)([\w\-:.@%]+)=/g, '$1bind:$2=');
  const pairs: string[] = [];
  for (const [, rawName, rawValue] of prepared.matchAll(ATTRIBUTE_PAIR_RE)) {
    const bound = rawValue === undefined || rawName.startsWith('bind:');
    let value = rawValue ?? 'true';
    if (value.startsWith('"') || value.startsWith("'")) value = value.slice(1, -1);
    let name = rawName.startsWith('bind:') ? rawName.slice(5) : rawName;
    if (name.startsWith('::')) name = name.slice(1);
    pairs.push(`'${name}' => ${bound ? value : `'${escapeQuotesOutsidePhp(value)}'`}`);
  }
  return pairs.join(',');
};

/**
 * What `componentString` emits for a tag, as far as the rest of the compiler
 * can tell: a `@component(…)` line holding the attributes as the component's
 * data (inline HTML, where later passes and the statement compiler still see
 * them), then PHP blocks.
 */
const componentExpansion = (name: string, attributes: string): string =>
  `##BEGIN-COMPONENT-CLASS##@component('Illuminate\\View\\AnonymousComponent', '${name}', ` +
  `['view' => 'components.${name}','data' => [${renderAttributes(attributes)}]])\n` +
  '<?php if (isset($attributes) && $attributes instanceof Illuminate\\View\\ComponentAttributeBag): ?>\n' +
  '<?php $attributes = $attributes->except(\\Illuminate\\View\\AnonymousComponent::ignoredParameterNames()); ?>\n' +
  '<?php endif; ?>\n' +
  '<?php $component->withAttributes([]); ?>';

/**
 * The template after Blade's component-tag pass, and the name of every
 * component tag it compiled, in compile order (self-closing tags, then
 * opening tags).
 */
export const compileComponentTags = (text: string): { text: string; components: string[] } => {
  const components: string[] = [];
  let s = replaceTags(text, slotTag, () => " @slot('slot', null, []) ");
  s = s.replace(SLOT_CLOSE_RE, ' @endslot');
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
