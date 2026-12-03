/**
 * Blade Processor
 *
 * Links Laravel Blade views to the views (and component classes) they name, using regex over the
 * template text (no tree-sitter dependency, like the Markdown processor).
 * Creates one IMPORTS edge (File → File) per referenced view for:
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
import { BLADE_VIEW_REFERENCE_REASON, BLADE_VIEW_RENDER_REASON } from '../graph/edge-reasons.js';
import { EnclosingCallableIndex } from './enclosing-callable.js';
import type { ExtractedViewRenderCall } from './workers/parse-worker.js';
import { generateId } from '../../lib/utils.js';
import type { KnowledgeGraph } from '../graph/types.js';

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
/**
 * Anonymous component tags. The name runs to the end of the tag name, so a
 * namespaced `<x-mail::message>` is read whole (and skipped below) rather
 * than cut to `mail`.
 */
const COMPONENT_TAG_RE = /<x-([a-z0-9][\w.:-]*)(?=[\s/>])/gi;
/** `x-slot` (also `x-slot:name`) and `x-dynamic-component` are Blade built-ins, not files. */
const BUILT_IN_COMPONENT_TAGS = new Set(['slot', 'dynamic-component']);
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
/** An inline `@php(…)` expression; removed through its matching `)`. */
const INLINE_PHP_RE = /(?<!@)@php\s*\(/g;
/** Opens a raw PHP section; it is removed through its closing `?>` (see `rawPhpEnd`). */
const RAW_PHP_OPEN_RE = /<\?(?:php\b|=)/g;
/** Letters, digits, `_`, `-`, `.` and `/` only: rejects `$var`, `{$x}` and `namespace::name`. */
const STATIC_VIEW_NAME_RE = /^[\w\-./]+$/;

interface BladeFile {
  path: string;
  content: string;
}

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
 * none. Returns the arguments and the index just past the closing `)`, or
 * null when it is missing.
 */
const scanArguments = (text: string, start: number): { args: string[]; end: number } | null => {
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
    if (stepArgument(scan, text[i])) return { args: scan.args, end: i + 1 };
    i++;
  }
  return null;
};

/** The arguments of a directive whose `(` ends just before `start`. Exported for unit tests. */
export const splitDirectiveArguments = (text: string, start: number): string[] | null =>
  scanArguments(text, start)?.args ?? null;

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
  const elements = splitDirectiveArguments(arg, open) ?? [];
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

/** Remove raw `<?php … ?>` / `<?= … ?>` sections; their contents are PHP, not Blade. */
const removeRawPhp = (text: string): string => {
  let out = '';
  let last = 0;
  for (const match of text.matchAll(RAW_PHP_OPEN_RE)) {
    if (match.index < last) continue;
    out += text.slice(last, match.index);
    last = rawPhpEnd(text, match.index + match[0].length);
  }
  return out + text.slice(last);
};

/** Remove each inline `@php(…)` expression; its contents are PHP, not Blade. */
const removeInlinePhp = (text: string): string => {
  let out = '';
  let last = 0;
  for (const match of text.matchAll(INLINE_PHP_RE)) {
    if (match.index < last) continue;
    const scanned = scanArguments(text, match.index + match[0].length);
    if (scanned === null) continue;
    out += text.slice(last, match.index);
    last = scanned.end;
  }
  return out + text.slice(last);
};

/**
 * The template as Blade's component-tag compiler sees it, in Blade's own
 * order: verbatim and `@php` blocks are stored, then comments go. Component
 * tags compile everywhere else, raw PHP and inline `@php(…)` included.
 */
const componentTagText = (content: string): string =>
  content
    .replace(BLADE_VERBATIM_RE, '')
    .replace(BLADE_PHP_BLOCK_RE, '')
    .replace(BLADE_COMMENT_RE, '');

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

/** Anonymous component names; named slots and package components are skipped. */
const componentNames = (text: string): string[] => {
  const components: string[] = [];
  for (const match of text.matchAll(COMPONENT_TAG_RE)) {
    const name = match[1];
    const lower = name.toLowerCase();
    // `x-slot:title` is a named slot; `x-package::name` is a package component.
    if (BUILT_IN_COMPONENT_TAGS.has(lower) || name.includes(':')) continue;
    components.push(name);
  }
  return components;
};

/** Every view name the template names. Exported for unit tests. */
export const extractBladeViewReferences = (
  content: string,
): { views: string[]; components: string[] } => {
  const tagText = componentTagText(content);
  // Directives compile only in inline HTML: not in raw PHP or inline `@php(…)`.
  const text = removeRawPhp(removeInlinePhp(tagText));
  const views: string[] = [];
  const directives = new RegExp(DIRECTIVE_RE);
  let match: RegExpExecArray | null;
  while ((match = directives.exec(text)) !== null) {
    // Without a closing `)` Blade compiles no argument list; keep scanning after the name.
    const scanned = scanArguments(text, directives.lastIndex);
    if (scanned === null) continue;
    if (Object.hasOwn(VIEW_ARGUMENT_INDEXES, match[1])) {
      views.push(...directiveViews(match[1], scanned.args));
    }
    // Resume after the arguments, never inside them.
    directives.lastIndex = scanned.end;
  }
  return {
    views: views.filter((name) => STATIC_VIEW_NAME_RE.test(name)),
    components: componentNames(tagText),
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

const BLADE_EXTENSION = '.blade.php';

/** The Blade file for a view path (`layouts/app`) under one root, if it exists. */
const findViewFile = (
  root: string,
  viewPath: string,
  allPathSet: ReadonlySet<string>,
): string | null => {
  const file = `${root}${viewPath}${BLADE_EXTENSION}`;
  return allPathSet.has(file) ? file : null;
};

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
 * returns. Only without one, the anonymous view:
 * `components/forms/input.blade.php`, else
 * `components/forms/input/index.blade.php`, else
 * `components/forms/input/input.blade.php`.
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

export const processBlade = (
  graph: KnowledgeGraph,
  files: BladeFile[],
  allPathSet: ReadonlySet<string>,
): { links: number } => {
  let totalLinks = 0;

  for (const file of files) {
    if (!isBladeTemplateFilename(file.path)) continue;

    const sourceId = generateId('File', file.path);
    if (!graph.getNode(sourceId)) continue;

    const roots = viewRootsFor(file.path);
    const { views, components } = extractBladeViewReferences(file.content);
    const targets = [
      ...views.map((name) => resolveView(name, roots, allPathSet)),
      ...components.map((tag) => resolveComponent(tag, roots, allPathSet)),
    ];

    const seen = new Set<string>();
    for (const targetPath of targets) {
      if (targetPath === null || targetPath === file.path || seen.has(targetPath)) continue;
      seen.add(targetPath);

      const targetId = generateId('File', targetPath);
      if (!graph.getNode(targetId)) continue;

      const linkKey = `${sourceId}->${targetId}`;
      graph.addRelationship({
        id: generateId('IMPORTS', linkKey),
        type: 'IMPORTS',
        sourceId,
        targetId,
        // Below 1.0: `config/view.php` can add view paths this scan does not read.
        confidence: 0.9,
        reason: BLADE_VIEW_REFERENCE_REASON,
      });
      totalLinks++;
    }
  }

  return { links: totalLinks };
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
 * Link PHP code to the Blade views it renders: one IMPORTS edge per
 * (renderer, view file). The renderer is the callable that holds the call,
 * under the same attribution as FETCHES edges (the parser's enclosing
 * callable, else the innermost span), so `impact` on a view reaches the
 * rendering method and only the routes that method handles. A call outside
 * any callable (a routes file's `Route::view`) is attributed to its file.
 */
export const processBladeViewRenders = (
  graph: KnowledgeGraph,
  calls: readonly ExtractedViewRenderCall[],
  allPathSet: ReadonlySet<string>,
): { links: number } => {
  if (calls.length === 0) return { links: 0 };
  const callables = new EnclosingCallableIndex(graph, new Set(calls.map((c) => c.filePath)));
  const seen = new Set<string>();
  const appRootOf = appRootResolver(allPathSet);
  const shadowed = shadowingFunctions(graph, calls, appRootOf);

  for (const call of calls) {
    if (!STATIC_VIEW_NAME_RE.test(call.viewName)) continue;
    // `view()` calls the app's own `view` (namespaced or global) when it declares one.
    if (isShadowed(call, shadowed, appRootOf)) continue;
    const targetPath = resolveView(
      call.viewName,
      viewRootsForCaller(call.filePath, appRootOf),
      allPathSet,
    );
    if (targetPath === null || targetPath === call.filePath) continue;

    const targetId = generateId('File', targetPath);
    const sourceId = callables.of(call) ?? generateId('File', call.filePath);
    if (!graph.getNode(sourceId) || !graph.getNode(targetId)) continue;

    const id = generateId('IMPORTS', `${sourceId}->${targetId}`);
    if (seen.has(id)) continue;
    seen.add(id);
    graph.addRelationship({
      id,
      type: 'IMPORTS',
      sourceId,
      targetId,
      // Below 1.0 for the same reason as view-to-view links: `config/view.php`
      // can add view paths this scan does not read.
      confidence: 0.9,
      reason: BLADE_VIEW_RENDER_REASON,
    });
  }

  return { links: seen.size };
};
