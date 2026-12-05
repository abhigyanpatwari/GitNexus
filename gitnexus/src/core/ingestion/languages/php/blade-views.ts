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

import { isBladeTemplateFilename, type GraphNode } from 'gitnexus-shared';
import type { KnowledgeGraph } from '../../../graph/types.js';
import type { TemplateLinker } from '../../language-provider.js';
import type { ExtractedViewRenderCall } from '../../workers/parse-worker.js';
import { compileComponentTags } from './blade-component-tags.js';
import { inlineHtmlSegments, skipQuoted } from './php-inline-html.js';
import { BLADE_VIEW_REFERENCE_REASON, BLADE_VIEW_RENDER_REASON } from './query-provider.js';

/** Laravel's default view directory, relative to the application root. */
const VIEWS_DIR = 'resources/views/';

/**
 * Any directive with an argument list, as Blade's compiler finds them
 * (`\B@(@?\w+…`): `@` not preceded by a word character, a name (`@@include`
 * names the escaped, literal `@include`), spaces or tabs, then `(`. Another
 * `@` may precede it, so `@endphp@include('x')` (after the `@php` block's
 * placeholder, which ends in `@`) and `a@@include('x')` still include `x`.
 * Blade compiles each match whole and resumes after its closing `)`, so
 * directive-like text inside any directive's arguments
 * (`@section('t', "@include('x')")`) is never compiled.
 */
const DIRECTIVE_RE = /(?<!\w)@(@?\w+(?:::\w+)?)[ \t]*\(/g;
/**
 * Which arguments hold view names: every directive Laravel compiles to a view
 * lookup. `@includeWhen` / `@includeUnless` take a condition first. The
 * `…First` directives take an array of candidates, of which Laravel renders
 * only the first that exists (`ViewFactory::first`). `@each` names the item view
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

/** PHP's whitespace between tokens: space, tab, newline and carriage return (not `\v`, `\f`, NBSP…). */
const isPhpSpace = (ch: string): boolean => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';

/** `trim()` for PHP's whitespace, not JavaScript's (which also strips NBSP, U+2028, U+FEFF…). */
const trimPhp = (text: string): string => {
  let from = 0;
  let to = text.length;
  while (from < to && isPhpSpace(text[from])) from++;
  while (to > from && isPhpSpace(text[to - 1])) to--;
  return text.slice(from, to);
};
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

interface ArgumentScan {
  args: string[];
  current: string;
  depth: number;
}

/** Feed one code character to the scan; true when it closes the argument list. */
const stepArgument = (scan: ArgumentScan, ch: string): boolean => {
  if (scan.depth === 0 && CLOSERS.includes(ch)) {
    scan.args.push(trimPhp(scan.current));
    return true;
  }
  if (scan.depth === 0 && ch === ',') {
    scan.args.push(trimPhp(scan.current));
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

/** The scan tables of one text (see `buildArgumentIndex`). */
interface ArgumentIndex {
  /** For a boundary `p`: the index just past the first closer at depth 0 on a scan from `p`, or -1. */
  closeEnd: Int32Array;
  /** For a boundary `p`: the first comma at depth 0 on a scan from `p` that has not closed by then, or -1. */
  topComma: Int32Array;
  /** The last index of a character that can start a comment (`#` or `/`), or -1. */
  lastCommentChar: number;
  /** Index just past the quoted string or PHP comment starting at `p`, or -1 when none starts there. */
  literalEnd: (p: number) => number;
}

/**
 * The index of the quoted strings and comments of `text`: where the quote loop
 * of `skipQuoted` stops from every position (hopping over `\x`), the next
 * newline and the next block-comment close, in one right to left pass.
 */
const buildLiteralEnd = (text: string): ((p: number) => number) => {
  const n = text.length;
  const quoteStop = { "'": new Int32Array(n + 2), '"': new Int32Array(n + 2) };
  const nextNewline = new Int32Array(n + 1).fill(n);
  const nextBlockClose = new Int32Array(n + 3).fill(-1);
  quoteStop["'"][n] = quoteStop['"'][n] = n;
  quoteStop["'"][n + 1] = quoteStop['"'][n + 1] = n + 1;
  for (let p = n - 1; p >= 0; p--) {
    const ch = text[p];
    const hop = Math.min(p + (ch === '\\' ? 2 : 1), n + 1);
    nextNewline[p] = ch === '\n' ? p : nextNewline[p + 1];
    nextBlockClose[p] = ch === '*' && text[p + 1] === '/' ? p : nextBlockClose[p + 1];
    quoteStop["'"][p] = ch === "'" ? p : quoteStop["'"][hop];
    quoteStop['"'][p] = ch === '"' ? p : quoteStop['"'][hop];
  }
  /** `skipPhpComment`, from the tables. */
  const commentEnd = (p: number): number => {
    const [ch, next] = [text[p], text[p + 1]];
    if ((ch === '/' && next === '/') || (ch === '#' && next !== '[')) return nextNewline[p];
    if (ch !== '/' || next !== '*') return -1;
    return nextBlockClose[p + 2] === -1 ? n : nextBlockClose[p + 2] + 2;
  };
  return (p) => {
    const ch = text[p];
    if (ch === "'" || ch === '"') return Math.min(quoteStop[ch][p + 1] + 1, n);
    return commentEnd(p);
  };
};

/**
 * What `scanArgumentList` computes from every starting point, in one right to
 * left pass: how a scan from `p` tokenises (quotes and comments are skipped as
 * one piece, everything else a character at a time) and where it ends. The end
 * of a scan from `p` is a function of `p` alone: past a closer, or, after an
 * opener, past the end of its group and then on from there. A run of unclosed
 * `@directive(` therefore costs one lookup each, not a rescan to the end of
 * the text each time.
 */
const buildArgumentIndex = (text: string): ArgumentIndex => {
  const n = text.length;
  const literalEnd = buildLiteralEnd(text);
  const closeEnd = new Int32Array(n + 1);
  const topComma = new Int32Array(n + 1);
  closeEnd[n] = topComma[n] = -1;
  let lastCommentChar = -1;
  for (let p = n - 1; p >= 0; p--) {
    const ch = text[p];
    if (lastCommentChar === -1 && COMMENT_START_RE.test(ch)) lastCommentChar = p;
    const literal = literalEnd(p);
    const next = literal === -1 ? p + 1 : literal;
    // Where the scan goes on: past a quote or comment, or past the group an opener starts (-1: unclosed).
    const resume = OPENERS.includes(ch) ? closeEnd[next] : next;
    if (CLOSERS.includes(ch)) {
      closeEnd[p] = p + 1;
      topComma[p] = -1;
    } else if (resume === -1) {
      closeEnd[p] = topComma[p] = -1;
    } else {
      closeEnd[p] = closeEnd[resume];
      topComma[p] = ch === ',' ? p : topComma[resume];
    }
  }
  return { closeEnd, topComma, lastCommentChar, literalEnd };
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
      return trimPhp(element.slice(i + 2));
    }
    i++;
  }
  return element;
};

/** The string literals among the elements of an array literal (`'k' => 'v'` counts as `'v'`). */
const elementStrings = (elements: readonly string[]): string[] => {
  const strings: string[] = [];
  for (const element of elements) {
    const literal = STRING_LITERAL_RE.exec(arrayElementValue(element));
    if (literal) strings.push(literal[2]);
  }
  return strings;
};

/**
 * The string-literal values of an array literal (`[…]` or `array(…)`), for the
 * `…First` directives, whose candidate views are the array's values. Anything
 * else (a variable, a function call) yields nothing.
 */
const arrayLiteralStrings = (arg: string): string[] => {
  const open = arg.startsWith('[') ? 1 : /^array[ \t\n\r]*\(/i.exec(arg)?.[0].length;
  if (open === undefined) return [];
  // An array cut short (see `segmentViews`) still yields the elements completed before the cut.
  return elementStrings(scanArgumentList(arg, open).args);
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

/**
 * Views a template renders, each as its candidates in Laravel's order: one
 * name for `@include('x')`, the static names of a `…First` array, of which
 * only the first that exists is rendered.
 */
type ViewCandidates = string[];

/** The static view names in one directive's arguments. */
const directiveViews = (directive: string, args: readonly string[]): ViewCandidates[] => {
  const views: ViewCandidates[] = [];
  for (const index of VIEW_ARGUMENT_INDEXES[directive]) {
    const arg = args[index];
    if (arg === undefined) continue;
    if (VIEW_ARRAY_DIRECTIVES.has(directive)) {
      views.push(arrayLiteralStrings(arg));
      continue;
    }
    const literal = STRING_LITERAL_RE.exec(arg);
    if (literal) views.push([literal[2]]);
  }
  return views;
};

const COMMENT_START_RE = /[#/]/;

/** The end of the whitespace and comments from `i` on. */
const skipTrivia = (text: string, i: number, index: ArgumentIndex): number => {
  let j = i;
  while (j < text.length) {
    const comment = text[j] === "'" || text[j] === '"' ? -1 : index.literalEnd(j);
    if (comment !== -1) j = comment;
    else if (isPhpSpace(text[j])) j++;
    else break;
  }
  return j;
};

/**
 * The elements `scanArgumentList` completes in an array that never closes: the
 * pieces between the commas at its top level, read from the index.
 */
const unclosedArrayElements = (text: string, open: number, index: ArgumentIndex): string[] => {
  const elements: string[] = [];
  for (let from = open, comma = index.topComma[from]; comma !== -1; comma = index.topComma[from]) {
    elements.push(trimPhp(text.slice(from, comma)));
    from = comma + 1;
  }
  return elements;
};

/**
 * The views of a footer directive whose argument list never closes: those of
 * the arguments `scanArgumentList` completes before the end of the text, of
 * which only the first can name a view, a string literal (`extends`) or an
 * array literal (`extendsFirst`). Reading on to the end of the text for every
 * such directive is quadratic, so a lone string is recognised from the index,
 * and so is an array, closed or not, when no comment can change how it reads.
 */
const cutShortString = (text: string, first: number, index: ArgumentIndex): string => {
  if (text[first] !== "'" && text[first] !== '"') return '';
  const end = index.literalEnd(first);
  const after = skipTrivia(text, end, index);
  // A longer argument (`'a' . $b`) is no literal; a comma or the end of the text ends this one.
  return after === text.length || text[after] === ',' ? text.slice(first, end) : '';
};

const cutShortArray = (text: string, start: number, index: ArgumentIndex): string[] => {
  const first = skipTrivia(text, start, index);
  const arrayEnd = text[first] === '[' ? index.closeEnd[first + 1] : -1;
  if (text[first] === '[' && arrayEnd === -1 && index.lastCommentChar < first) {
    return elementStrings(unclosedArrayElements(text, first + 1, index));
  }
  const array = arrayEnd === -1 ? '' : text.slice(start, arrayEnd);
  if (arrayEnd !== -1 && !COMMENT_START_RE.test(array)) {
    return arrayLiteralStrings(trimPhp(scanArgumentList(array, 0).current));
  }
  const scan = scanArgumentList(text, start);
  return arrayLiteralStrings(scan.args.length > 0 ? scan.args[0] : trimPhp(scan.current));
};

const cutShortViews = (
  text: string,
  start: number,
  directive: string,
  index: ArgumentIndex,
): ViewCandidates[] => {
  if (VIEW_ARRAY_DIRECTIVES.has(directive)) return [cutShortArray(text, start, index)];
  const literal = cutShortString(text, skipTrivia(text, start, index), index);
  return directiveViews(directive, [literal]);
};

/**
 * The view names one stretch of inline HTML compiles to, as Blade's statement
 * compiler finds them. A directive whose argument list does not close inside
 * the stretch (a component tag in its arguments expanded into PHP, say) is
 * never replaced: Blade's lazy match stops at the first `)`, where scanning
 * resumes, and only a footer directive's compiled expression survives, with
 * the arguments completed before the cut.
 */
const segmentViews = (segment: string): ViewCandidates[] => {
  const views: ViewCandidates[] = [];
  const directives = new RegExp(DIRECTIVE_RE);
  const lastParen = segment.lastIndexOf(')');
  let index: ArgumentIndex | undefined;
  let match: RegExpExecArray | null;
  while ((match = directives.exec(segment)) !== null) {
    const name = match[1];
    const start = directives.lastIndex;
    index ??= buildArgumentIndex(segment);
    if (index.closeEnd[start] !== -1) {
      const scan = scanArgumentList(segment, start);
      if (Object.hasOwn(VIEW_ARGUMENT_INDEXES, name)) {
        views.push(...directiveViews(name, scan.args));
      }
      directives.lastIndex = scan.end;
      continue;
    }
    // Without any `)` Blade compiles no argument list; keep scanning after the name.
    const close = start > lastParen ? -1 : segment.indexOf(')', start);
    if (close === -1) continue;
    if (FOOTER_DIRECTIVES.has(name)) {
      views.push(...cutShortViews(segment, start, name, index));
    }
    directives.lastIndex = close + 1;
  }
  return views;
};

/**
 * The view lookups and component tags the template compiles to, as Laravel's
 * BladeCompiler compiles it: each lookup's static candidates in order, so a
 * `…First` directive resolves to its first existing view only.
 */
const bladeLookups = (content: string): { views: ViewCandidates[]; components: string[] } => {
  const { text, components } = precompile(content);
  return {
    views: inlineHtmlSegments(text)
      .flatMap(segmentViews)
      .map((names) => names.filter((name) => STATIC_VIEW_NAME_RE.test(name)))
      .filter((names) => names.length > 0),
    // `package::name` resolves through a registered namespace, never a project file.
    components: components.filter((tag) => !FRAMEWORK_COMPONENTS.has(tag) && !tag.includes('::')),
  };
};

/**
 * Every view name and component tag the template compiles to, as Laravel's
 * BladeCompiler compiles it. Exported for unit tests.
 */
export const extractBladeViewReferences = (
  content: string,
): { views: string[]; components: string[] } => {
  const { views, components } = bladeLookups(content);
  return { views: views.flat(), components };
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

/**
 * `layouts.app` → `layouts/app`. Laravel turns every `/` of a name into `.`
 * and every `.` into `/` (`ViewName::normalize`, `FileViewFinder`), and the
 * file system reads a run of separators as one, so `layouts//app`,
 * `layouts..app` and `.layouts.app` all name `layouts/app`.
 */
const viewNameToPath = (name: string): string => name.replaceAll(/[./]+/g, '/').replace(/^\//, '');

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
  const last = segments.at(-1);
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
  const { views, components } = bladeLookups(content);
  const firstExisting = (names: ViewCandidates): string | null => {
    for (const name of names) {
      const file = resolveView(name, roots, allPathSet);
      if (file !== null) return file;
    }
    return null;
  };
  const targets = new Set<string>();
  for (const target of [
    ...views.map(firstExisting),
    ...components.map((tag) => resolveComponent(tag, roots, allPathSet)),
  ]) {
    if (target !== null && target !== filePath) targets.add(target);
  }
  return [...targets];
};

/**
 * View roots for PHP code that renders a view. In a Laravel app (its root
 * holds `artisan`) that is the app's own `resources/views/` alone: Laravel's
 * view finder never looks in another app's. Outside one, nearest first: the
 * `resources/views/` folder of each enclosing directory, ending at the
 * top-level one.
 */
const viewRootsForCaller = (filePath: string, appRootOf: AppRootOf): string[] => {
  const appRoot = appRootOf(filePath);
  if (appRoot !== null) return [appRoot === '' ? VIEWS_DIR : `${appRoot}/${VIEWS_DIR}`];
  const roots: string[] = [];
  let dir = filePath.includes('/') ? filePath.slice(0, filePath.lastIndexOf('/')) : '';
  for (;;) {
    roots.push(dir === '' ? VIEWS_DIR : `${dir}/${VIEWS_DIR}`);
    if (dir === '') return roots;
    dir = dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : '';
  }
};

/** A Namespace node: a name, file and line span. */
type SpanNode = Pick<GraphNode, 'properties'>;

/**
 * The namespace a declaration on `line` belongs to: the last namespace
 * declared at or before it, unless that one is a braced block
 * (`namespace A { … }`, spanning several lines) that has already closed.
 */
const namespaceAtLine = (namespaces: readonly SpanNode[], line: number): string | undefined => {
  let owner: SpanNode | undefined;
  for (const ns of namespaces) {
    const start = ns.properties.startLine ?? -1;
    if (start <= line && (owner === undefined || start > (owner.properties.startLine ?? -1))) {
      owner = ns;
    }
  }
  if (owner === undefined) return undefined;
  const start = owner.properties.startLine ?? -1;
  const end = owner.properties.endLine ?? start;
  return end > start && line > end ? undefined : owner.properties.name;
};

/** The last `\`-separated segment of a qualified name. */
const shortName = (qualified: string): string => qualified.slice(qualified.lastIndexOf('\\') + 1);

/** Lookup key for a function: its language, then its lowercase qualified name. */
const functionKey = (language: string | undefined, qualified: string): string =>
  `${language ?? ''}:${qualified.toLowerCase()}`;

/**
 * Whether a file is a third-party dependency (Composer's `vendor/`). Laravel's
 * own `helpers.php` declares the global `view()` there, behind
 * `function_exists`, so it is the helper itself, never a project override.
 */
const isDependencyPath = (filePath: string): boolean =>
  filePath.startsWith('vendor/') || filePath.includes('/vendor/');

/** A project Function node whose short name is one of `names`. */
const isCandidateFunction = (node: GraphNode, names: ReadonlySet<string>): boolean =>
  node.label === 'Function' &&
  names.has(node.properties.name.toLowerCase()) &&
  !isDependencyPath(node.properties.filePath);

/** The file every Laravel application has at its root, and nothing else does. */
const APP_ROOT_MARKER = 'artisan';

/**
 * The Laravel application a file belongs to: the nearest folder above it
 * holding an `artisan` file (`''` for the repository root), or null when the
 * file is in none, such as shared code outside every app.
 */
type AppRootOf = (filePath: string) => string | null;

const appRootResolver = (allPathSet: ReadonlySet<string>): AppRootOf => {
  const cache = new Map<string, string | null>();
  const rootOf = (dir: string): string | null => {
    const cached = cache.get(dir);
    if (cached !== undefined) return cached;
    const marker = dir === '' ? APP_ROOT_MARKER : `${dir}/${APP_ROOT_MARKER}`;
    let root: string | null;
    if (allPathSet.has(marker)) root = dir;
    else if (dir === '') root = null;
    else root = rootOf(dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : '');
    cache.set(dir, root);
    return root;
  };
  return (filePath) =>
    rootOf(filePath.includes('/') ? filePath.slice(0, filePath.lastIndexOf('/')) : '');
};

/**
 * Where each shadowing function is declared, by {@link functionKey}: the app
 * roots of its declarations (null for one outside every app, which any app
 * may load).
 */
type DeclaredFunctions = ReadonlyMap<string, ReadonlySet<string | null>>;

/**
 * {@link functionKey} of every project Function node whose short name is in
 * `names` (`<namespace>\<name>`, or just `<name>` in the global namespace),
 * with the app root of each declaration. Function nodes do not store their
 * namespace, so it is read off the Namespace nodes of the same file.
 */
const declaredFunctionKeys = (
  graph: KnowledgeGraph,
  names: ReadonlySet<string>,
  appRootOf: AppRootOf,
): Map<string, Set<string | null>> => {
  const namespacesByFile = new Map<string, SpanNode[]>();
  const functions: GraphNode[] = [];
  graph.forEachNode((node) => {
    if (node.label === 'Namespace') {
      const list = namespacesByFile.get(node.properties.filePath) ?? [];
      list.push(node);
      namespacesByFile.set(node.properties.filePath, list);
    } else if (isCandidateFunction(node, names)) {
      functions.push(node);
    }
  });
  const declared = new Map<string, Set<string | null>>();
  for (const fn of functions) {
    const namespaces = namespacesByFile.get(fn.properties.filePath) ?? [];
    const ns = namespaceAtLine(namespaces, fn.properties.startLine ?? -1);
    const qualified = ns ? `${ns}\\${fn.properties.name}` : fn.properties.name;
    const key = functionKey(fn.properties.language, qualified);
    const roots = declared.get(key) ?? new Set<string | null>();
    roots.add(appRootOf(fn.properties.filePath));
    declared.set(key, roots);
  }
  return declared;
};

/**
 * The project functions that shadow a framework helper at some call site
 * (see `ExtractedViewRenderCall.shadowedBy`), with where each is declared.
 */
const shadowingFunctions = (
  graph: KnowledgeGraph,
  calls: readonly ExtractedViewRenderCall[],
  appRootOf: AppRootOf,
): DeclaredFunctions => {
  const names = new Set<string>();
  for (const call of calls) {
    for (const candidate of call.shadowedBy ?? []) names.add(shortName(candidate).toLowerCase());
  }
  return names.size === 0 ? new Map() : declaredFunctionKeys(graph, names, appRootOf);
};

/**
 * Whether PHP calls a project function instead of the helper: one declared in
 * the caller's own app, or outside every app. Independent apps never load
 * each other's files, so a `view()` declared in one does not shadow the
 * helper in another.
 */
const isShadowed = (
  call: ExtractedViewRenderCall,
  shadowed: DeclaredFunctions,
  appRootOf: AppRootOf,
): boolean => {
  const callerRoot = appRootOf(call.filePath);
  return (
    call.shadowedBy?.some((candidate) => {
      const roots = shadowed.get(functionKey(call.language, candidate));
      return roots !== undefined && (roots.has(null) || roots.has(callerRoot));
    }) ?? false
  );
};

/**
 * The Blade view each PHP render call renders, resolved as Laravel resolves
 * it: nothing when the app shadows the helper the call names, and the name
 * looked up only in the caller's own app.
 */
const resolveBladeRenders = (
  calls: readonly ExtractedViewRenderCall[],
  graph: KnowledgeGraph,
  allPathSet: ReadonlySet<string>,
): Map<ExtractedViewRenderCall, string> => {
  const targets = new Map<ExtractedViewRenderCall, string>();
  if (calls.length === 0) return targets;
  const appRootOf = appRootResolver(allPathSet);
  const shadowed = shadowingFunctions(graph, calls, appRootOf);
  for (const call of calls) {
    if (!STATIC_VIEW_NAME_RE.test(call.viewName)) continue;
    // `view()` calls the app's own `view` (namespaced or global) when it declares one.
    if (isShadowed(call, shadowed, appRootOf)) continue;
    const target = resolveView(
      call.viewName,
      viewRootsForCaller(call.filePath, appRootOf),
      allPathSet,
    );
    if (target !== null && target !== call.filePath) targets.set(call, target);
  }
  return targets;
};

/** Laravel Blade templates for the template-links phase. */
export const bladeTemplateLinker: TemplateLinker = {
  isTemplate: isBladeTemplateFilename,
  reason: BLADE_VIEW_REFERENCE_REASON,
  references: bladeReferences,
  renders: { reason: BLADE_VIEW_RENDER_REASON, resolve: resolveBladeRenders },
};
