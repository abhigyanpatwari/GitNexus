/**
 * Laravel Blade views
 *
 * The files a Blade view references, found in the template text the way
 * Laravel's BladeCompiler compiles it and resolved the way its view finder
 * and component compiler resolve them (no tree-sitter dependency). The
 * template-links phase turns each into an IMPORTS edge (File → File):
 *
 *   @extends('layouts.app')          @include('partials.nav')
 *   @includeIf('partials.promo')     @includeWhen($cond, 'partials.admin')
 *   @includeUnless($cond, 'x.y')     @includeFirst(['custom.nav', 'nav'])
 *   @component('components.alert')   @each('orders.row', $orders, 'order')
 *   <x-alert />  <x-forms.input />   (the class component, else the anonymous view)
 *
 * Only static view names are linked. A name built at runtime (`$view`,
 * `"{$prefix}.nav"`), a namespaced name (`mail::message`), or a name with no
 * matching file is skipped rather than guessed.
 */

import { isBladeTemplateFilename } from 'gitnexus-shared';
import type { TemplateLinker } from '../../language-provider.js';
import { compileComponentTags } from './blade-component-tags.js';
import { BLADE_VIEW_REFERENCE_REASON } from './query-provider.js';

/** Laravel's default view directory, relative to the application root. */
const VIEWS_DIR = 'resources/views/';

/**
 * Any directive with an argument list, as Blade's compiler finds them: `@`
 * not preceded by a word character, a name (`@@include` names the escaped,
 * literal `@include`), spaces or tabs, then `(`. Blade compiles each match
 * whole and resumes after its closing `)`, so directive-like text inside any
 * directive's arguments (`@section('t', "@include('x')")`) is never compiled.
 */
const DIRECTIVE_RE = /(?<![\w@])@(@?\w+(?:::\w+)?)[ \t]*\(/g;
/**
 * Which arguments hold view names: every directive Laravel compiles to a view
 * lookup. `@includeWhen` / `@includeUnless` take a condition first. The
 * `…First` directives take an array, and every listed view is a dependency
 * because whichever exists first is rendered. `@each` names the item view
 * first and, optionally, the view rendered for an empty collection fourth (a
 * `raw|…` fallback is text, and fails the static-name check).
 */
const VIEW_ARGUMENT_INDEXES: Readonly<Record<string, readonly number[]>> = {
  extends: [0],
  extendsFirst: [0],
  include: [0],
  includeIf: [0],
  includeFirst: [0],
  includeIsolated: [0],
  component: [0],
  componentFirst: [0],
  each: [0, 3],
  includeWhen: [1],
  includeUnless: [1],
};
/** Directives whose view argument is an array of candidate views. */
const VIEW_ARRAY_DIRECTIVES = new Set(['extendsFirst', 'includeFirst', 'componentFirst']);
const STRING_LITERAL_RE = /^(['"])([^'"]*)\1$/;
const OPENERS = '([{';
const CLOSERS = ')]}';
/** `x-dynamic-component` is Laravel's own `DynamicComponent` class, never a project file. */
const FRAMEWORK_COMPONENTS = new Set(['dynamic-component']);
/** Directives Blade compiles into the template's footer, so a broken argument list still lands there. */
const FOOTER_DIRECTIVES = new Set(['extends', 'extendsFirst']);
/** `{{-- … --}}` comments are never rendered, so references inside them are not dependencies. */
const BLADE_COMMENT_RE = /\{\{--[\s\S]*?--\}\}/g;
/**
 * `@verbatim … @endverbatim` is output as literal text, so directives and
 * component tags inside it are not dependencies. Blade stores these blocks
 * before it strips comments, and they are removed here in the same order,
 * with Laravel's own pattern (`storeVerbatimBlocks`).
 */
const BLADE_VERBATIM_RE = /(?<!@)@verbatim[\s\S]*?@endverbatim/g;
/**
 * `@php … @endphp` blocks hold PHP, not Blade. Laravel's `storePhpBlocks`
 * stores everything from `@php` to the next `@endphp`, so an inline `@php(…)`
 * followed later by a block takes the markup between them along; this is its
 * pattern.
 */
const BLADE_PHP_BLOCK_RE = /(?<!@)@php[\s\S]*?@endphp/g;
/** Opens a raw PHP section, which ends at its closing `?>` (see `rawPhpEnd`). */
const RAW_PHP_OPEN_RE = /<\?(?:php\b|=)/g;
/** Letters, digits, `_`, `-`, `.` and `/` only: rejects `$var`, `{$x}` and `namespace::name`. */
const STATIC_VIEW_NAME_RE = /^[\w\-./]+$/;

/**
 * Index just past a PHP comment starting at `i` (`//` or `#` to the end of
 * the line, `/* … *\/` to its close), or -1 when no comment starts there.
 * `#[` opens a PHP 8 attribute, not a comment.
 */
const skipPhpComment = (text: string, i: number): number => {
  const ch = text[i];
  const next = text[i + 1];
  if ((ch === '/' && next === '/') || (ch === '#' && next !== '[')) {
    const end = text.indexOf('\n', i);
    return end === -1 ? text.length : end;
  }
  if (ch === '/' && next === '*') {
    const end = text.indexOf('*/', i + 2);
    return end === -1 ? text.length : end + 2;
  }
  return -1;
};

/** Index just past a quoted string starting at `i`, or -1 when no quote starts there. */
const skipQuoted = (text: string, i: number): number => {
  const quote = text[i];
  if (quote !== "'" && quote !== '"') return -1;
  let j = i + 1;
  while (j < text.length && text[j] !== quote) j += text[j] === '\\' ? 2 : 1;
  return Math.min(j + 1, text.length);
};

interface ArgumentScan {
  args: string[];
  current: string;
  depth: number;
}

/** Feed one code character to the scan; true when it closes the argument list. */
const stepArgument = (scan: ArgumentScan, ch: string): boolean => {
  if (scan.depth === 0 && CLOSERS.includes(ch)) {
    scan.args.push(scan.current.trim());
    return true;
  }
  if (scan.depth === 0 && ch === ',') {
    scan.args.push(scan.current.trim());
    scan.current = '';
    return false;
  }
  if (OPENERS.includes(ch)) scan.depth++;
  else if (CLOSERS.includes(ch)) scan.depth--;
  scan.current += ch;
  return false;
};

/**
 * Walk a directive's arguments, starting just after its `(`, splitting on
 * the commas that are not inside brackets, quotes or PHP comments, so
 * `in_array($a, $b)` stays one argument and a commented-out `, 'x'` adds
 * none. `end` is the index just past the closing `)`, or -1 when the text
 * ends first; `args` then holds the arguments completed before that.
 */
const scanArgumentList = (text: string, start: number): ArgumentScan & { end: number } => {
  const scan: ArgumentScan = { args: [], current: '', depth: 0 };
  let i = start;
  while (i < text.length) {
    const quoted = skipQuoted(text, i);
    if (quoted !== -1) {
      scan.current += text.slice(i, quoted);
      i = quoted;
      continue;
    }
    const comment = skipPhpComment(text, i);
    if (comment !== -1) {
      i = comment;
      continue;
    }
    if (stepArgument(scan, text[i])) return { ...scan, end: i + 1 };
    i++;
  }
  return { ...scan, end: -1 };
};

/**
 * The value of one array element: `'k' => 'v'` → `'v'`, `'v'` → `'v'`. The
 * key of an associative element is never a view, so only the part after a
 * top-level `=>` is kept.
 */
const arrayElementValue = (element: string): string => {
  let depth = 0;
  let i = 0;
  while (i < element.length - 1) {
    const quoted = skipQuoted(element, i);
    if (quoted !== -1) {
      i = quoted;
      continue;
    }
    const ch = element[i];
    if (OPENERS.includes(ch)) depth++;
    else if (CLOSERS.includes(ch)) depth--;
    else if (depth === 0 && ch === '=' && element[i + 1] === '>') {
      return element.slice(i + 2).trim();
    }
    i++;
  }
  return element;
};

/**
 * The string-literal values of an array literal (`[…]` or `array(…)`), for the
 * `…First` directives, whose candidate views are the array's values. Anything
 * else (a variable, a function call) yields nothing.
 */
const arrayLiteralStrings = (arg: string): string[] => {
  const open = arg.startsWith('[') ? 1 : /^array\s*\(/i.exec(arg)?.[0].length;
  if (open === undefined) return [];
  // An array cut short (see `segmentViews`) still yields the elements completed before the cut.
  const elements = scanArgumentList(arg, open).args;
  const strings: string[] = [];
  for (const element of elements) {
    const literal = STRING_LITERAL_RE.exec(arrayElementValue(element));
    if (literal) strings.push(literal[2]);
  }
  return strings;
};

/** A heredoc (`<<<EOT`, `<<<"EOT"`) or nowdoc (`<<<'EOT'`) opener, matched at one position. */
const HEREDOC_OPEN_RE = /<<<[ \t]*(['"]?)([A-Za-z_\x80-￿][\w\x80-￿]*)\1\r?\n/y;

/** A character that can continue a PHP label. */
const LABEL_CHAR_RE = /[\w\x80-￿]/;

/**
 * Index just past the first line, from `from` on, that starts (after spaces
 * or tabs) with `label` not followed by another label character; the end of
 * the text when there is none.
 */
const closingLabelEnd = (text: string, from: number, label: string): number => {
  let line = from;
  while (line < text.length) {
    let j = line;
    while (text[j] === ' ' || text[j] === '\t') j++;
    const after = j + label.length;
    if (text.startsWith(label, j) && !LABEL_CHAR_RE.test(text[after] ?? '')) return after;
    const newline = text.indexOf('\n', j);
    if (newline === -1) return text.length;
    line = newline + 1;
  }
  return text.length;
};

/**
 * Index just past a heredoc or nowdoc string starting at `i`, or -1 when none
 * starts there. Its body is literal text, `?>` and quotes included, up to the
 * line that starts with the closing label (indented since PHP 7.3); unclosed,
 * it runs to the end of the text.
 */
const skipHeredoc = (text: string, i: number): number => {
  HEREDOC_OPEN_RE.lastIndex = i;
  const open = HEREDOC_OPEN_RE.exec(text);
  if (open === null) return -1;
  return closingLabelEnd(text, HEREDOC_OPEN_RE.lastIndex, open[2]);
};

/**
 * Index of the end of a `//` or `#` line comment starting at `i` (its newline,
 * or the `?>` that also ends it), or -1 when none starts there. `#[` opens a
 * PHP 8 attribute, not a comment.
 */
const skipLineComment = (text: string, i: number): number => {
  const isComment = text.startsWith('//', i) || (text[i] === '#' && text[i + 1] !== '[');
  if (!isComment) return -1;
  const newline = text.indexOf('\n', i);
  const tag = text.indexOf('?>', i);
  const ends = [newline, tag].filter((index) => index !== -1);
  return ends.length === 0 ? text.length : Math.min(...ends);
};

/**
 * Index just past the PHP literal or comment starting at `i` that can hold
 * a `?>` which does not end the section (a quoted string, heredoc, nowdoc or
 * block comment), or the end of a line comment; -1 when none starts there.
 */
const skipPhpLiteral = (text: string, i: number): number => {
  const quoted = skipQuoted(text, i);
  if (quoted !== -1) return quoted;
  const heredoc = skipHeredoc(text, i);
  if (heredoc !== -1) return heredoc;
  return skipLineComment(text, i);
};

/**
 * Index just past the `?>` that closes a raw PHP section whose code starts
 * at `start`, or the end of the text. A `?>` inside a quoted string, a
 * heredoc or nowdoc, or a block comment does not close it; PHP ends line
 * comments at `?>` too.
 */
const rawPhpEnd = (text: string, start: number): number => {
  let i = start;
  while (i < text.length) {
    const literal = skipPhpLiteral(text, i);
    if (literal !== -1) {
      i = literal;
    } else if (text.startsWith('/*', i)) {
      const close = text.indexOf('*/', i + 2);
      i = close === -1 ? text.length : close + 2;
    } else if (text.startsWith('?>', i)) {
      return i + 2;
    } else {
      i++;
    }
  }
  return text.length;
};

/**
 * The stretches of inline HTML between raw `<?php … ?>` / `<?= … ?>` sections:
 * Blade compiles directives in each one separately (`T_INLINE_HTML` tokens).
 */
const inlineHtmlSegments = (text: string): string[] => {
  const segments: string[] = [];
  let last = 0;
  for (const match of text.matchAll(RAW_PHP_OPEN_RE)) {
    if (match.index < last) continue;
    segments.push(text.slice(last, match.index));
    last = rawPhpEnd(text, match.index + match[0].length);
  }
  segments.push(text.slice(last));
  return segments;
};

/**
 * The template as Blade compiles it before any directive, in Blade's own
 * order: verbatim and `@php` blocks stored (as `@__raw_block_N__@`), then
 * comments stripped, then component tags compiled.
 */
const precompile = (content: string): { text: string; components: string[] } => {
  let block = 0;
  const store = () => `@__raw_block_${block++}__@`;
  return compileComponentTags(
    content
      .replace(BLADE_VERBATIM_RE, store)
      .replace(BLADE_PHP_BLOCK_RE, store)
      .replace(BLADE_COMMENT_RE, ''),
  );
};

/** The static view names in one directive's arguments. */
const directiveViews = (directive: string, args: readonly string[]): string[] => {
  const views: string[] = [];
  for (const index of VIEW_ARGUMENT_INDEXES[directive]) {
    const arg = args[index];
    if (arg === undefined) continue;
    if (VIEW_ARRAY_DIRECTIVES.has(directive)) {
      views.push(...arrayLiteralStrings(arg));
      continue;
    }
    const literal = STRING_LITERAL_RE.exec(arg);
    if (literal) views.push(literal[2]);
  }
  return views;
};

/**
 * The view names one stretch of inline HTML compiles to, as Blade's statement
 * compiler finds them. A directive whose argument list does not close inside
 * the stretch (a component tag in its arguments expanded into PHP, say) is
 * never replaced: Blade's lazy match stops at the first `)`, where scanning
 * resumes, and only a footer directive's compiled expression survives, with
 * the arguments completed before the cut.
 */
const segmentViews = (segment: string): string[] => {
  const views: string[] = [];
  const directives = new RegExp(DIRECTIVE_RE);
  let match: RegExpExecArray | null;
  while ((match = directives.exec(segment)) !== null) {
    const name = match[1];
    const start = directives.lastIndex;
    const scan = scanArgumentList(segment, start);
    const isView = Object.hasOwn(VIEW_ARGUMENT_INDEXES, name);
    if (scan.end !== -1) {
      if (isView) views.push(...directiveViews(name, scan.args));
      directives.lastIndex = scan.end;
      continue;
    }
    // Without any `)` Blade compiles no argument list; keep scanning after the name.
    const close = segment.indexOf(')', start);
    if (close === -1) continue;
    if (FOOTER_DIRECTIVES.has(name)) {
      const partial = scan.args.length > 0 ? scan.args : [scan.current.trim()];
      views.push(...directiveViews(name, partial));
    }
    directives.lastIndex = close + 1;
  }
  return views;
};

/**
 * Every view name and component tag the template compiles to, as Laravel's
 * BladeCompiler compiles it. Exported for unit tests.
 */
export const extractBladeViewReferences = (
  content: string,
): { views: string[]; components: string[] } => {
  const { text, components } = precompile(content);
  const views = inlineHtmlSegments(text).flatMap(segmentViews);
  return {
    views: views.filter((name) => STATIC_VIEW_NAME_RE.test(name)),
    // `package::name` resolves through a registered namespace, never a project file.
    components: components.filter((tag) => !FRAMEWORK_COMPONENTS.has(tag) && !tag.includes('::')),
  };
};

/**
 * The views root a template's names resolve against: the `resources/views/`
 * folder of the app it lives in (an app in a subfolder has its own, and
 * Laravel never looks in another app's). A template outside any
 * `resources/views/` falls back to the repository's top-level one.
 */
const viewRootsFor = (filePath: string): string[] => {
  const index = filePath.lastIndexOf(VIEWS_DIR);
  if (index === 0 || (index > 0 && filePath[index - 1] === '/')) {
    return [filePath.slice(0, index + VIEWS_DIR.length)];
  }
  return [VIEWS_DIR];
};

/** `layouts.app` → `layouts/app`. Laravel accepts both separators. */
const viewNameToPath = (name: string): string => name.replaceAll('.', '/');

/** The file extensions Laravel's `FileViewFinder` tries, in its order. */
const VIEW_EXTENSIONS = ['.blade.php', '.php', '.css', '.html'];

/** The file `FileViewFinder` finds for a view path (`layouts/app`) under one root. */
const findViewFile = (
  root: string,
  viewPath: string,
  allPathSet: ReadonlySet<string>,
): string | null =>
  VIEW_EXTENSIONS.map((ext) => `${root}${viewPath}${ext}`).find((p) => allPathSet.has(p)) ?? null;

const resolveView = (
  name: string,
  roots: string[],
  allPathSet: ReadonlySet<string>,
): string | null => {
  for (const root of roots) {
    const file = findViewFile(root, viewNameToPath(name), allPathSet);
    if (file !== null) return file;
  }
  return null;
};

/** `date-picker` → `DatePicker`: Laravel's `ucfirst(Str::camel(…))` for one name segment. */
const studlySegment = (segment: string): string =>
  segment
    .split(/[-_\s]+/)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join('');

/**
 * The classes Laravel tries for `<x-forms.date-picker>`, beside the views
 * root's application: `app/View/Components/Forms/DatePicker.php`, then the
 * class named after its folder, `app/View/Components/Forms/DatePicker/DatePicker.php`.
 */
const componentClassPaths = (tag: string, root: string): string[] => {
  const classes = `${root.slice(0, -VIEWS_DIR.length)}app/View/Components`;
  const segments = tag.split('.').map(studlySegment);
  const name = segments.join('/');
  const last = segments[segments.length - 1];
  return [`${classes}/${name}.php`, `${classes}/${name}/${last}.php`];
};

/**
 * Laravel's component lookup order (`ComponentTagCompiler::componentClass`):
 * a class component first (`<x-forms.input>` →
 * `app/View/Components/Forms/Input.php`, else the class named after its
 * folder, `Forms/Input/Input.php`), which renders the view its own `render()`
 * returns. Only without one, the anonymous view: `components.forms.input`,
 * else `components.forms.input.index`, else `components.forms.input.input`,
 * each found as `FileViewFinder` finds views.
 */
const resolveComponent = (
  tag: string,
  roots: string[],
  allPathSet: ReadonlySet<string>,
): string | null => {
  const base = `components/${viewNameToPath(tag)}`;
  const last = base.slice(base.lastIndexOf('/') + 1);
  for (const root of roots) {
    for (const candidate of componentClassPaths(tag, root)) {
      if (allPathSet.has(candidate)) return candidate;
    }
    for (const viewPath of [base, `${base}/index`, `${base}/${last}`]) {
      const file = findViewFile(root, viewPath, allPathSet);
      if (file !== null) return file;
    }
  }
  return null;
};

/**
 * The files a Blade view references, resolved as Laravel resolves them: each
 * view name and component tag once, never the view itself.
 */
const bladeReferences = (
  filePath: string,
  content: string,
  allPathSet: ReadonlySet<string>,
): string[] => {
  const roots = viewRootsFor(filePath);
  const { views, components } = extractBladeViewReferences(content);
  const targets = new Set<string>();
  for (const target of [
    ...views.map((name) => resolveView(name, roots, allPathSet)),
    ...components.map((tag) => resolveComponent(tag, roots, allPathSet)),
  ]) {
    if (target !== null && target !== filePath) targets.add(target);
  }
  return [...targets];
};

/** Laravel Blade templates for the template-links phase. */
export const bladeTemplateLinker: TemplateLinker = {
  isTemplate: isBladeTemplateFilename,
  reason: BLADE_VIEW_REFERENCE_REASON,
  references: bladeReferences,
};
