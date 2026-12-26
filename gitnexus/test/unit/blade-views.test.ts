import { describe, expect, it } from 'vitest';
import {
  bladeTemplateLinker,
  extractBladeViewReferences,
} from '../../src/core/ingestion/languages/php/blade-views.js';
import { BLADE_VIEW_REFERENCE_REASON } from '../../src/core/ingestion/languages/php/query-provider.js';
import {
  linkTemplates,
  linkViewRenders,
} from '../../src/core/ingestion/pipeline-phases/template-links.js';
import type { ExtractedViewRenderCall } from '../../src/core/ingestion/workers/parse-worker.js';
import type { KnowledgeGraph } from '../../src/core/graph/types.js';
import { createKnowledgeGraph } from '../../src/core/graph/graph.js';
import { generateId } from '../../src/lib/utils.js';
import { SupportedLanguages } from 'gitnexus-shared';

/** Blade links as the template-links phase adds them with the PHP provider's linker. */
const processBlade = (
  graph: KnowledgeGraph,
  files: { path: string; content: string }[],
  allPathSet: ReadonlySet<string>,
) => ({ links: linkTemplates(graph, bladeTemplateLinker, files, allPathSet) });

/** Render links as the template-links phase adds them with the PHP provider's resolver. */
const processBladeViewRenders = (
  graph: KnowledgeGraph,
  calls: readonly ExtractedViewRenderCall[],
  allPathSet: ReadonlySet<string>,
) => {
  const renders = bladeTemplateLinker.renders;
  if (!renders) throw new Error('the PHP provider resolves render calls');
  return { links: linkViewRenders(graph, renders, calls, allPathSet) };
};

describe('extractBladeViewReferences', () => {
  it('reads the view name from each directive', () => {
    const { views } = extractBladeViewReferences(`
@extends('layouts.app')
@include("partials.nav")
@includeIf('partials.promo', ['x' => 1])
@component('components.card')
@each('orders.row', $orders, 'order')
@includeWhen($user->isAdmin(), 'partials.admin')
@includeUnless($hidden, 'partials.footer')
@includeFirst(['custom.header', "partials.header"])
`);
    expect(views).toEqual([
      'layouts.app',
      'partials.nav',
      'partials.promo',
      'components.card',
      'orders.row',
      'partials.admin',
      'partials.footer',
      'custom.header',
      'partials.header',
    ]);
  });

  it('keeps commas inside a condition or data array out of the argument split', () => {
    const { views } = extractBladeViewReferences(`
@includeWhen(in_array($item, $items), 'partials.item')
@includeUnless(str_contains($title, ','), "partials.plain", ['a' => f(1, 2)])
@include('partials.card', ['tags' => implode(', ', $tags)])
@includeWhen($open, $dynamicView)
@include('partials.unclosed'
`);
    expect(views).toEqual(['partials.item', 'partials.plain', 'partials.card']);
  });

  it('reads only the values of an @includeFirst array, never its keys', () => {
    const { views } = extractBladeViewReferences(`
@includeFirst(['label' => 'partials.nav', 'fallback' => "partials.menu"])
@includeFirst(array('custom.header', 'partials.header'), ['title' => 'Home'])
@includeFirst($candidates)
`);
    expect(views).toEqual(['partials.nav', 'partials.menu', 'custom.header', 'partials.header']);
  });

  it('reads the empty-collection view of @each, but not a raw| fallback', () => {
    const { views } = extractBladeViewReferences(`
@each('posts.row', $posts, 'post', 'posts.empty')
@each('posts.row', $posts, 'post', 'raw|<p>None</p>')
@each('posts.row', $posts, 'post', $emptyView)
`);
    expect(views).toEqual(['posts.row', 'posts.empty', 'posts.row', 'posts.row']);
  });

  it('ignores directive-like text inside @php blocks and raw PHP', () => {
    const { views } = extractBladeViewReferences(`
@php
  // @include('partials.in-php-block')
  $label = "@include('partials.in-php-string')";
@endphp
<?php /* @include('partials.in-raw-php') */ ?>
@include('partials.after')
`);
    expect(views).toEqual(['partials.after']);
  });

  it('ignores directive-like text inside inline @php(...) expressions, but not component tags', () => {
    const { views, components } = extractBladeViewReferences(`
@php($text = "@include('partials.in-inline-php') <x-fake />")
@php ($nested = f('a', ['b' => ")"]))
@include('partials.after-inline')
`);
    expect(views).toEqual(['partials.after-inline']);
    // Blade compiles component tags before directives, inside @php(...) too.
    expect(components).toEqual(['fake']);
  });

  it('stores everything from an inline @php(...) to the next @endphp, as Blade does', () => {
    // Laravel's storePhpBlocks matches /@php(.*?)@endphp/s, inline form included.
    const { views } = extractBladeViewReferences(`
@php($count = 1)
@include('partials.between')
@php
  // @include('partials.in-block')
@endphp
@include('partials.after')
`);
    expect(views).toEqual(['partials.after']);
  });

  it('reads component tags inside raw PHP, which Blade compiles before PHP runs', () => {
    const result = extractBladeViewReferences(`
<?php
$doc = <<<'HTML'
<x-alert /> @include('partials.in-nowdoc')
HTML;
/* <x-card /> */
?>
<x-badge />
`);
    expect(result).toEqual({ views: [], components: ['alert', 'card', 'badge'] });
  });

  it('does not end a raw PHP section at ?> inside a string or block comment', () => {
    const { views } = extractBladeViewReferences(`
<?php $s = "?> @include('partials.in-string')"; /* ?> @include('partials.in-comment') */ ?>
@include('partials.after-raw')
`);
    expect(views).toEqual(['partials.after-raw']);
  });

  it('does not end a raw PHP section at ?> inside a heredoc or nowdoc', () => {
    const { views } = extractBladeViewReferences(`
<?php
$nowdoc = <<<'TXT'
    Literal ?> @include('partials.in-nowdoc') here.
    TXT;
$heredoc = <<<"HTML"
<p>?> @include('partials.in-heredoc')</p>
HTML;
$bare = <<<EOT
?> @include('partials.in-bare-heredoc')
EOT;
?>
@include('partials.after-raw')
`);
    expect(views).toEqual(['partials.after-raw']);
  });

  it('ends a line comment at its newline or ?>, even with a quote inside', () => {
    const { views } = extractBladeViewReferences(`
<?php // don't stop here ?>
@include('partials.after-slash-comment')
<?php # it's PHP
$x = 1; ?>
@include('partials.after-hash-comment')
<?php #[Attribute] class A {} ?>
@include('partials.after-attribute')
`);
    expect(views).toEqual([
      'partials.after-slash-comment',
      'partials.after-hash-comment',
      'partials.after-attribute',
    ]);
  });

  it('ignores commas and brackets inside PHP comments in directive arguments', () => {
    const { views } = extractBladeViewReferences(`
@includeWhen($show /* , 'partials.commented' */, 'partials.real')
@includeUnless(
  $hidden, // skip it, 'partials.line-comment'
  'partials.kept'
)
@include('partials.styled', ['color' => '#fff'])
`);
    expect(views).toEqual(['partials.real', 'partials.kept', 'partials.styled']);
  });

  it('ignores directives and component tags inside @verbatim blocks', () => {
    const result = extractBladeViewReferences(`
@verbatim
  <p>Write @include('partials.help') to embed the help box.</p>
  <x-alert />
@endverbatim
@include('partials.nav')
<x-badge />
`);
    expect(result).toEqual({ views: ['partials.nav'], components: ['badge'] });
  });

  it('keeps escaped block openings and still stores the next unescaped block', () => {
    const { views } = extractBladeViewReferences(`
@@verbatim @include('a.one') @endverbatim
@verbatim @include('a.hidden') @endverbatim
@@php @include('a.two') @endphp
@php @include('a.hidden') @endphp
@include('a.three')
`);
    expect(views).toEqual(['a.one', 'a.two', 'a.three']);
  });

  it('ends a @verbatim block at the first @endverbatim, as Blade does', () => {
    // Laravel's storeVerbatimBlocks matches /@verbatim(\s*)(.*?)@endverbatim/s, no word boundary.
    const { views } = extractBladeViewReferences(`
@verbatim
@include('a.inside')
@endverbatimx
@include('b.after')
`);
    expect(views).toEqual(['b.after']);
  });

  it('reads anonymous component tags and ignores Blade built-in tags', () => {
    const { components } = extractBladeViewReferences(
      `<x-alert type="error"><x-slot name="title">Hi</x-slot></x-alert>
<x-forms.input name="q" /><x-user-card /><x-dynamic-component :component="$c" />`,
    );
    // In Blade's compile order: self-closing tags first, then opening tags.
    expect(components).toEqual(['forms.input', 'user-card', 'alert']);
  });

  it('keeps namespaced component tags whole and skips them, along with named slots', () => {
    const { components } = extractBladeViewReferences(
      `<x-mail::message /><x-admin::alert>Hi</x-admin::alert><x-slot:title>T</x-slot:title><x-card>`,
    );
    expect(components).toEqual(['card']);
  });

  it('skips dynamic, namespaced, escaped, and commented-out references', () => {
    const { views } = extractBladeViewReferences(`
@include($view)
@include("{$prefix}.nav")
@include('mail::message')
@@include('partials.literal')
{{-- @include('partials.old') --}}
{{--
  @extends('layouts.legacy')
--}}
`);
    expect(views).toEqual([]);
  });

  it('never reads directive-like text inside any directive argument as a directive', () => {
    const { views } = extractBladeViewReferences(`
@include('partials.card', ['note' => "@include('partials.quoted')"])
@section('title', "@extends('layouts.quoted')")
@if(str_contains($s, "@include('partials.condition')"))
@includeWhen($open, 'partials.real', ['x' => '@each("posts.quoted", $p, "p")'])
@@include('partials.escaped', ['y' => "@include('partials.inside-escaped')"])
@include('partials.after')
`);
    expect(views).toEqual(['partials.card', 'partials.real', 'partials.after']);
  });
});

describe('processBlade', () => {
  const graphWithFiles = (paths: string[]) => {
    const graph = createKnowledgeGraph();
    for (const filePath of paths) {
      graph.addNode({
        id: generateId('File', filePath),
        label: 'File',
        properties: { name: filePath, filePath },
      });
    }
    return graph;
  };

  const importsFrom = (graph: ReturnType<typeof createKnowledgeGraph>, sourcePath: string) =>
    [...graph.iterRelationshipsByType('IMPORTS')]
      .filter((r) => r.sourceId === generateId('File', sourcePath))
      .map((r) => graph.getNode(r.targetId)?.properties.filePath)
      .sort();

  it('links a view to the existing views it names, once each', () => {
    const paths = [
      'resources/views/home.blade.php',
      'resources/views/layouts/app.blade.php',
      'resources/views/components/alert.blade.php',
    ];
    const graph = graphWithFiles(paths);

    const result = processBlade(
      graph,
      [
        {
          path: 'resources/views/home.blade.php',
          content: `@extends('layouts.app') @extends('layouts/app')
<x-alert /> @include('partials.missing')`,
        },
      ],
      new Set(paths),
    );

    expect(result.links).toBe(2);
    expect(importsFrom(graph, 'resources/views/home.blade.php')).toEqual([
      'resources/views/components/alert.blade.php',
      'resources/views/layouts/app.blade.php',
    ]);
    const reasons = [...graph.iterRelationshipsByType('IMPORTS')].map((r) => r.reason);
    expect(reasons).toEqual([BLADE_VIEW_REFERENCE_REASON, BLADE_VIEW_REFERENCE_REASON]);
  });

  it('resolves components in Laravel order and never links a namespaced tag locally', () => {
    const paths = [
      'resources/views/home.blade.php',
      'resources/views/components/card/card.blade.php',
      'resources/views/components/panel/index.blade.php',
      'resources/views/components/panel/panel.blade.php',
      'resources/views/components/mail.blade.php',
    ];
    const graph = graphWithFiles(paths);

    processBlade(
      graph,
      [
        {
          path: 'resources/views/home.blade.php',
          content: `<x-card /><x-panel /><x-mail::message />`,
        },
      ],
      new Set(paths),
    );

    expect(importsFrom(graph, 'resources/views/home.blade.php')).toEqual([
      // card/card.blade.php: the repeated-name file.
      'resources/views/components/card/card.blade.php',
      // index.blade.php wins over panel/panel.blade.php, as in Laravel.
      'resources/views/components/panel/index.blade.php',
    ]);
  });

  it('links only the views named outside quoted directive arguments', () => {
    const paths = [
      'resources/views/home.blade.php',
      'resources/views/partials/card.blade.php',
      'resources/views/partials/quoted.blade.php',
      'resources/views/layouts/quoted.blade.php',
    ];
    const graph = graphWithFiles(paths);

    const result = processBlade(
      graph,
      [
        {
          path: 'resources/views/home.blade.php',
          content: `@include('partials.card', ['note' => "@include('partials.quoted')"])
@section('title', "@extends('layouts.quoted')")`,
        },
      ],
      new Set(paths),
    );

    expect(result.links).toBe(1);
    expect(importsFrom(graph, 'resources/views/home.blade.php')).toEqual([
      'resources/views/partials/card.blade.php',
    ]);
  });

  it('links a class component instead of the anonymous view of the same name', () => {
    const paths = [
      'resources/views/home.blade.php',
      'app/View/Components/Alert.php',
      'resources/views/components/alert.blade.php',
      'app/View/Components/Forms/DatePicker.php',
      'resources/views/components/forms/date-picker.blade.php',
      'resources/views/components/badge.blade.php',
      'backend/resources/views/home.blade.php',
      'backend/app/View/Components/Alert.php',
      'backend/resources/views/components/alert.blade.php',
    ];
    const graph = graphWithFiles(paths);

    const result = processBlade(
      graph,
      [
        {
          path: 'resources/views/home.blade.php',
          content: `<x-alert /><x-forms.date-picker /><x-badge />`,
        },
        { path: 'backend/resources/views/home.blade.php', content: `<x-alert />` },
      ],
      new Set(paths),
    );

    expect(result.links).toBe(4);
    expect(importsFrom(graph, 'resources/views/home.blade.php')).toEqual([
      'app/View/Components/Alert.php',
      'app/View/Components/Forms/DatePicker.php',
      // No class: the anonymous view.
      'resources/views/components/badge.blade.php',
    ]);
    // An app in a subfolder uses its own class component.
    expect(importsFrom(graph, 'backend/resources/views/home.blade.php')).toEqual([
      'backend/app/View/Components/Alert.php',
    ]);
  });

  it('resolves names against the views folder of an app in a subfolder first', () => {
    const paths = [
      'backend/resources/views/home.blade.php',
      'backend/resources/views/layouts/app.blade.php',
      'resources/views/layouts/app.blade.php',
    ];
    const graph = graphWithFiles(paths);

    processBlade(
      graph,
      [{ path: 'backend/resources/views/home.blade.php', content: `@extends('layouts.app')` }],
      new Set(paths),
    );

    expect(importsFrom(graph, 'backend/resources/views/home.blade.php')).toEqual([
      'backend/resources/views/layouts/app.blade.php',
    ]);
  });

  /** What one template among `paths` links to. */
  const linksOf = (paths: string[], path: string, content: string) => {
    const graph = graphWithFiles(paths);
    processBlade(graph, [{ path, content }], new Set(paths));
    return importsFrom(graph, path);
  };

  it('links the views of @extendsFirst, @includeIsolated and @componentFirst', () => {
    const paths = [
      'resources/views/home.blade.php',
      'resources/views/layouts/app.blade.php',
      'resources/views/partials/isolated.blade.php',
      'resources/views/components/alert.blade.php',
    ];
    const content = `@extendsFirst(['layouts.custom', 'layouts.app'])
@includeIsolated('partials.isolated', ['x' => 1])
@componentFirst(['components.custom', 'components.alert']) body @endcomponent`;
    expect(linksOf(paths, 'resources/views/home.blade.php', content)).toEqual([
      'resources/views/components/alert.blade.php',
      'resources/views/layouts/app.blade.php',
      'resources/views/partials/isolated.blade.php',
    ]);
  });

  it('links only the first existing candidate of a …First directive, as Laravel renders it', () => {
    const home = 'resources/views/home.blade.php';
    const paths = [
      home,
      'resources/views/custom/header.blade.php',
      'resources/views/partials/header.blade.php',
      'resources/views/layouts/app.blade.php',
      'resources/views/layouts/fallback.blade.php',
      'resources/views/partials/footer.blade.php',
    ];
    const content = `@extendsFirst(['layouts.app', 'layouts.fallback'])
@includeFirst(['custom.header', 'partials.header'])
@includeFirst(['custom.missing', 'partials.footer', 'partials.header'])`;
    expect(linksOf(paths, home, content)).toEqual([
      // Both exist: only the first is rendered, never layouts.fallback.
      'resources/views/custom/header.blade.php',
      'resources/views/layouts/app.blade.php',
      // custom.missing has no file, so partials.footer is the first that exists.
      'resources/views/partials/footer.blade.php',
    ]);
  });

  it.each([
    "@includeFirst([$theme, 'fallback'])",
    "@extendsFirst(['vendor::layout', 'fallback'])",
    "@componentFirst(array('missing', resolveView(), 'fallback'))",
    "@includeFirst(['theme' => \"$name.header\", 'fallback'])",
  ])('does not select a fallback past an unresolved candidate in %s', (content) => {
    const home = 'resources/views/home.blade.php';
    expect(extractBladeViewReferences(content).views).toContain('fallback');
    expect(linksOf([home, 'resources/views/fallback.blade.php'], home, content)).toEqual([]);
  });

  it('can select a view before a dynamic candidate', () => {
    const home = 'resources/views/home.blade.php';
    const target = 'resources/views/first.blade.php';
    expect(linksOf([home, target], home, "@includeFirst(['missing', 'first', $other])")).toEqual([
      target,
    ]);
  });

  // Both checked against illuminate/view v13.45.0: Blade's `\B@` finds a directive
  // after another `@`, and `FileViewFinder` reads a run of separators as one.
  it('finds a directive right after a stored @php or @verbatim block, or after a word and @@', () => {
    const home = 'resources/views/home.blade.php';
    const paths = [home, 'resources/views/p/one.blade.php', 'resources/views/p/two.blade.php'];
    paths.push('resources/views/p/three.blade.php', 'resources/views/p/four.blade.php');
    paths.push('resources/views/p/five.blade.php');
    const content = `@php $y = 1; @endphp@include('p.one')@verbatim x @endverbatim@include('p.two') a@@include('p.three') @@include('p.four') @@@include('p.five')`;
    expect(linksOf(paths, home, content)).toEqual([
      'resources/views/p/one.blade.php',
      'resources/views/p/three.blade.php',
      'resources/views/p/two.blade.php',
    ]);
  });

  it('reads a run of . and / in a view name as one separator, as the view finder does', () => {
    const home = 'resources/views/home.blade.php';
    const paths = [home, 'resources/views/p/one.blade.php', 'resources/views/p/two.blade.php'];
    paths.push('resources/views/layouts/app.blade.php', 'resources/views/x/b.blade.php');
    const content = `@include('p..one') @include('p//two') @include('.layouts.app') @include('x/b') @include('p/')`;
    expect(linksOf(paths, home, content)).toEqual([
      'resources/views/layouts/app.blade.php',
      'resources/views/p/one.blade.php',
      'resources/views/p/two.blade.php',
      'resources/views/x/b.blade.php',
    ]);
  });

  it('links a template the compiler breaks exactly as it compiles', () => {
    // Compiled PHP fails php -l: the tag breaks `@include('a.outer', …)`, and
    // Blade resumes after the tag, so the quoted include there compiles.
    const paths = [
      'resources/views/home.blade.php',
      'resources/views/a/outer.blade.php',
      'resources/views/b/inner.blade.php',
      'resources/views/c/next.blade.php',
      'resources/views/components/icon.blade.php',
    ];
    const content = `@include('a.outer', ['x' => '<x-icon />', 'y' => "@include('b.inner')"]) @include('c.next')`;
    expect(linksOf(paths, 'resources/views/home.blade.php', content)).toEqual([
      'resources/views/b/inner.blade.php',
      'resources/views/c/next.blade.php',
      'resources/views/components/icon.blade.php',
    ]);
  });

  it('links a component class named after its folder before the anonymous view', () => {
    // ComponentTagCompiler tries App\View\Components\Card, then App\View\Components\Card\Card.
    const paths = [
      'resources/views/home.blade.php',
      'app/View/Components/Card/Card.php',
      'resources/views/components/card/card.blade.php',
    ];
    expect(linksOf(paths, 'resources/views/home.blade.php', `<x-card />`)).toEqual([
      'app/View/Components/Card/Card.php',
    ]);
  });

  it('never falls back to the views folder of another app', () => {
    const paths = [
      'backend/resources/views/home.blade.php',
      'resources/views/layouts/only-root.blade.php',
    ];
    const home = 'backend/resources/views/home.blade.php';
    expect(linksOf(paths, home, `@extends('layouts.only-root')`)).toEqual([]);
  });

  it('finds views by every extension Laravel tries, in its order', () => {
    // FileViewFinder tries blade.php, php, css, then html, for component views too.
    const paths = [
      'resources/views/home.blade.php',
      'resources/views/partials/plain.php',
      'resources/views/partials/both.blade.php',
      'resources/views/partials/both.php',
      'resources/views/components/legacy.php',
    ];
    const content = `@include('partials.plain') @include('partials.both') <x-legacy />`;
    expect(linksOf(paths, 'resources/views/home.blade.php', content)).toEqual([
      'resources/views/components/legacy.php',
      'resources/views/partials/both.blade.php',
      'resources/views/partials/plain.php',
    ]);
  });

  it('ignores files that are not Blade templates', () => {
    const paths = ['app/Http/Kernel.php', 'resources/views/layouts/app.blade.php'];
    const graph = graphWithFiles(paths);

    const result = processBlade(
      graph,
      [{ path: 'app/Http/Kernel.php', content: `// @extends('layouts.app')` }],
      new Set(paths),
    );

    expect(result.links).toBe(0);
  });
});

describe('processBladeViewRenders', () => {
  const VIEW = 'resources/views/home.blade.php';
  const CONTROLLER = 'app/Http/HomeController.php';
  const HELPERS = 'app/helpers.php';

  interface DeclNode {
    label: 'Namespace' | 'Function';
    name: string;
    start: number;
    end: number;
    filePath?: string;
    language?: string;
  }

  /** A graph with the view, the controller, and `nodes` (in `helpers.php` unless stated). */
  const graphWith = (nodes: DeclNode[]) => {
    const graph = createKnowledgeGraph();
    for (const filePath of [VIEW, CONTROLLER]) {
      graph.addNode({
        id: generateId('File', filePath),
        label: 'File',
        properties: { name: filePath, filePath },
      });
    }
    for (const node of nodes) {
      const filePath = node.filePath ?? HELPERS;
      graph.addNode({
        id: generateId(node.label, `${filePath}:${node.name}:${node.start}`),
        label: node.label,
        properties: {
          name: node.name,
          filePath,
          startLine: node.start,
          endLine: node.end,
          language: node.language ?? SupportedLanguages.PHP,
        },
      });
    }
    return graph;
  };

  const render = (graph: ReturnType<typeof createKnowledgeGraph>, shadowedBy?: string[]) =>
    processBladeViewRenders(
      graph,
      [
        {
          filePath: CONTROLLER,
          viewName: 'home',
          lineNumber: 5,
          enclosingId: null,
          language: SupportedLanguages.PHP,
          shadowedBy,
        },
      ],
      new Set([VIEW, CONTROLLER]),
    ).links;

  it('skips a render whose helper a namespaced project function shadows', () => {
    const graph = graphWith([
      { label: 'Namespace', name: 'App\\Http', start: 2, end: 2 },
      { label: 'Function', name: 'view', start: 4, end: 6 },
    ]);
    // PHP names are case-insensitive: `View()` in the controller calls it too.
    expect(render(graph, ['App\\HTTP\\View', 'view'])).toBe(0);
  });

  it('keeps the render when no function with that qualified name exists', () => {
    const graph = graphWith([
      { label: 'Namespace', name: 'App\\Support', start: 2, end: 2 },
      { label: 'Function', name: 'view', start: 4, end: 6 },
    ]);
    expect(render(graph, ['App\\Http\\view', 'view'])).toBe(1);
    // A facade or `Route::view` call has no candidate and always links.
    expect(render(graph)).toBe(1);
  });

  it('skips a render when the project redeclares the global helper', () => {
    const graph = graphWith([{ label: 'Function', name: 'view', start: 4, end: 6 }]);
    expect(render(graph, ['view'])).toBe(0);
    expect(render(graph, ['App\\Http\\view', 'view'])).toBe(0);
  });

  it("ignores Laravel's own helper under vendor/ and functions in other languages", () => {
    const graph = graphWith([
      {
        label: 'Function',
        name: 'view',
        start: 9,
        end: 12,
        filePath: 'vendor/laravel/framework/src/Illuminate/Foundation/helpers.php',
      },
      {
        label: 'Function',
        name: 'view',
        start: 0,
        end: 2,
        filePath: 'resources/js/app.js',
        language: SupportedLanguages.JavaScript,
      },
    ]);
    expect(render(graph, ['App\\Http\\view', 'view'])).toBe(1);
  });

  it('reads the namespace of a function from the braced block around it', () => {
    // namespace App\\Http { … } on lines 2-4, then `namespace { function view() }`.
    const closed = graphWith([
      { label: 'Namespace', name: 'App\\Http', start: 2, end: 4 },
      { label: 'Function', name: 'view', start: 7, end: 7 },
    ]);
    expect(render(closed, ['App\\Http\\view'])).toBe(1);
    expect(render(closed, ['view'])).toBe(0);
    const inside = graphWith([
      { label: 'Namespace', name: 'App\\Http', start: 2, end: 4 },
      { label: 'Function', name: 'view', start: 3, end: 3 },
    ]);
    expect(render(inside, ['App\\Http\\view'])).toBe(0);
    expect(render(inside, ['view'])).toBe(1);
  });

  describe('in a repository holding several independent apps', () => {
    /** `apps/shop` and `apps/admin` are Laravel apps; `shared/` belongs to neither. */
    const app = (root: string) => ({
      view: `${root}/resources/views/home.blade.php`,
      controller: `${root}/app/Http/HomeController.php`,
    });
    const shop = app('apps/shop');
    const admin = app('apps/admin');
    const allPaths = [
      'apps/shop/artisan',
      'apps/admin/artisan',
      shop.view,
      shop.controller,
      admin.view,
      admin.controller,
    ];

    /**
     * Render edges as `<caller file> -> <view file>`, given where `view()` is
     * declared, for both apps calling `view(viewName)` among `allPaths` and `extraPaths`.
     */
    const renders = (declaredIn: string[], viewName = 'home', extraPaths: string[] = []) => {
      const graph = graphWith(
        declaredIn.map((filePath) => ({
          label: 'Function',
          name: 'view',
          start: 4,
          end: 6,
          filePath,
        })),
      );
      for (const filePath of [...allPaths, ...extraPaths]) {
        graph.addNode({
          id: generateId('File', filePath),
          label: 'File',
          properties: { name: filePath, filePath },
        });
      }
      const call = (filePath: string) => ({
        filePath,
        viewName,
        lineNumber: 5,
        enclosingId: null,
        language: SupportedLanguages.PHP,
        shadowedBy: ['view'],
      });
      processBladeViewRenders(
        graph,
        [call(shop.controller), call(admin.controller)],
        new Set([...allPaths, ...declaredIn, ...extraPaths]),
      );
      return [...graph.iterRelationshipsByType('IMPORTS')]
        .map(
          (r) =>
            `${graph.getNode(r.sourceId)?.properties.filePath} -> ${graph.getNode(r.targetId)?.properties.filePath}`,
        )
        .sort();
    };

    it("lets a view() declared in one app shadow only that app's calls", () => {
      expect(renders(['apps/admin/app/helpers.php'])).toEqual([
        `${shop.controller} -> ${shop.view}`,
      ]);
    });

    it('lets a view() declared outside every app shadow all of them', () => {
      expect(renders(['shared/helpers.php'])).toEqual([]);
    });

    it('reads a run of separators in a rendered view name as the view finder does', () => {
      // `view('.home')` loads home.blade.php: FileViewFinder turns the dot into
      // a slash and the file system reads `views//home` as `views/home`.
      expect(renders([], '.home')).toEqual(
        [`${admin.controller} -> ${admin.view}`, `${shop.controller} -> ${shop.view}`].sort(),
      );
    });

    it("never resolves a view outside the caller's own app", () => {
      // Laravel's FileViewFinder for apps/shop looks only in apps/shop/resources/views.
      expect(renders([], 'only-root', ['resources/views/only-root.blade.php'])).toEqual([]);
    });

    it('links every app when none declares its own view()', () => {
      expect(renders([])).toEqual([
        `${admin.controller} -> ${admin.view}`,
        `${shop.controller} -> ${shop.view}`,
      ]);
    });
  });
});

/**
 * Templates checked against Laravel's own BladeCompiler (illuminate/view v13.45.0):
 * `views` and `components` are what its compiled PHP references, including for
 * templates whose compiled PHP does not parse (`validPhp: false`, per `php -l`).
 * Components that never resolve to a project file (`x-dynamic-component`,
 * `package::name`) are left out, as GitNexus leaves them out.
 */
const COMPILER_CHECKED: {
  name: string;
  template: string;
  views: string[];
  components: string[];
  validPhp: boolean;
}[] = [
  {
    name: 'closing tag in arguments',
    template: "@include('a.close', ['x' => '</x-panel>'])",
    views: ['a.close'],
    components: [],
    validPhp: true,
  },
  {
    name: 'opening slot in arguments',
    template: "@include('a.slot', ['x' => '<x-slot name=\"t\">'])",
    views: ['a.slot'],
    components: [],
    validPhp: false,
  },
  {
    name: 'tag in arguments, then a quoted include and a later include',
    template:
      "@include('a.outer', ['x' => '<x-icon />', 'y' => \"@include('b.inner')\"]) @include('c.next')",
    views: ['b.inner', 'c.next'],
    components: ['icon'],
    validPhp: false,
  },
  {
    name: 'tag in @includeIf arguments',
    template: "@includeIf('a.if', ['x' => '<x-icon />'])",
    views: [],
    components: ['icon'],
    validPhp: false,
  },
  {
    name: 'tag in @includeUnless arguments',
    template: "@includeUnless($no, 'a.unless', ['x' => '<x-icon />'])",
    views: [],
    components: ['icon'],
    validPhp: false,
  },
  {
    name: 'tag in @includeFirst arguments',
    template: "@includeFirst(['a.first', 'a.second'], ['x' => '<x-icon />'])",
    views: [],
    components: ['icon'],
    validPhp: false,
  },
  {
    name: "tag in the second @each's arguments",
    template: "@each('a.each', $items, 'item', 'a.empty') @each('a.each2', ['<x-icon />'], 'item')",
    views: ['a.each', 'a.empty'],
    components: ['icon'],
    validPhp: false,
  },
  {
    name: 'tag in @component arguments',
    template: "@component('a.comp', ['x' => '<x-icon />']) body @endcomponent",
    views: [],
    components: ['icon'],
    validPhp: false,
  },
  {
    name: 'tag in @extendsFirst arguments',
    template: "@extendsFirst(['a.ext1', 'a.ext2'], ['x' => '<x-icon />'])",
    views: ['a.ext1', 'a.ext2'],
    components: ['icon'],
    validPhp: false,
  },
  {
    name: 'opening tag in arguments',
    template: "@include('a.open', ['x' => '<x-panel>'])",
    views: [],
    components: ['panel'],
    validPhp: true,
  },
  {
    name: 'concatenated tag text in raw PHP',
    template: '<?php $s = "<x-alert " . $attrs . ">"; ?>\n<x-badge />',
    views: [],
    components: ['badge'],
    validPhp: true,
  },
  {
    name: 'tag in a double-quoted argument',
    template: "@include('a.one', ['label' => \"<x-icon/>\"])",
    views: [],
    components: ['icon'],
    validPhp: false,
  },
  {
    name: 'tag in @extends arguments',
    template: "@extends('a.six', ['x' => '<x-icon />'])",
    views: ['a.six'],
    components: ['icon'],
    validPhp: false,
  },
  {
    name: 'tag between directives',
    template: "@include('a.seven') <x-icon /> @include('a.eight')",
    views: ['a.eight', 'a.seven'],
    components: ['icon'],
    validPhp: true,
  },
  {
    name: 'self-closing named slot in arguments',
    template: "@include('a.nine', ['x' => '<x-slot:title />'])",
    views: [],
    components: ['slot:title'],
    validPhp: false,
  },
  {
    name: 'dynamic component in arguments',
    template: "@include('a.ten', ['x' => '<x-dynamic-component component=\"icon\" />'])",
    views: [],
    components: [],
    validPhp: false,
  },
  {
    name: 'tag in a quoted array value',
    template: "@include('partial', ['label' => '<x-admin-only />'])",
    views: [],
    components: ['admin-only'],
    validPhp: false,
  },
  {
    name: "tag inside another tag's attribute",
    template: '<x-a title="<x-b>"/>',
    views: [],
    components: ['a', 'b'],
    validPhp: false,
  },
  {
    name: 'tag inside an @extendsFirst array',
    template: "@extendsFirst(['a.first', '<x-i/>', 'a.third'])",
    views: ['a.first'],
    components: ['i'],
    validPhp: false,
  },
  {
    name: 'include after a tag in @section arguments',
    template: "@section('t', '<x-a/>' . \"@include('z.after')\")",
    views: ['z.after'],
    components: ['a'],
    validPhp: false,
  },
  {
    name: 'directive text in a bound attribute',
    template: '<x-a :title="@include(\'z.attr\')"/>',
    views: [],
    components: ['a'],
    validPhp: true,
  },
  {
    name: '@extends without a closing parenthesis',
    template: "@extends('a.b', f(x)\n<p>x</p>",
    views: ['a.b'],
    components: [],
    validPhp: false,
  },
  {
    name: '@include without a closing parenthesis',
    template: "@include('a.b', f(x)\n<p>x</p>",
    views: [],
    components: [],
    validPhp: true,
  },
  {
    name: 'uppercase X is not a tag',
    template: '<X-alert/> <x-ok/>',
    views: [],
    components: ['ok'],
    validPhp: true,
  },
  {
    name: '@class with nested parentheses',
    template: "<x-a @class(['p' => ($x)]) /><x-b @class(['q' => (]) />",
    views: [],
    components: ['a'],
    validPhp: true,
  },
  {
    name: 'attribute bag echo',
    template: "<x-a {{ $attributes->merge(['c' => 1]) }} /><x-b {{ $attributes }}>",
    views: [],
    components: ['a', 'b'],
    validPhp: false,
  },
  {
    name: 'unquoted value cut at >',
    template: '<x-a b=c>d/> <x-e f=g/>',
    views: [],
    components: ['a', 'e'],
    validPhp: false,
  },
  {
    name: 'slot forms',
    template: '<x-card><x-slot:title>T</x-slot><x-slot name="foot" class="x">F</x-slot></x-card>',
    views: [],
    components: ['card'],
    validPhp: true,
  },
  {
    name: 'raw PHP between directive arguments',
    template: "@include('a.b'<?php echo 1; ?>) @include('c.d')",
    views: ['c.d'],
    components: [],
    validPhp: false,
  },
  {
    name: 'attribute value opening PHP',
    template: '<x-code t="<?php" /> @include(\'z.after\')',
    views: [],
    components: ['code'],
    validPhp: false,
  },
  {
    name: 'attribute named data opening PHP',
    template: '<x-code data="<?php" /> @include(\'z.after2\')',
    views: [],
    components: ['code'],
    validPhp: false,
  },
  {
    name: 'plain attributes, then an include',
    template: "<x-a t=\"v\" title='It''s' /> @include('z.plain')",
    views: ['z.plain'],
    components: [],
    validPhp: true,
  },
  {
    name: 'bound attribute with parentheses in arguments',
    template: "@include('a.b', ['x' => '<x-a :t=\"f(1)\" />']) @include('z.next')",
    views: ['z.next'],
    components: ['a'],
    validPhp: false,
  },
  {
    name: 'attribute with a quote, then an include',
    template: "<x-a t=\"it's\" /> @include('z.quote')",
    views: ['z.quote'],
    components: ['a'],
    validPhp: true,
  },
  {
    name: 'echo in an attribute, then an include',
    template: '<x-a t="{{ $v }}" /> @include(\'z.echo\')',
    views: ['z.echo'],
    components: ['a'],
    validPhp: true,
  },
  {
    name: 'arguments padded with characters PHP does not read as whitespace',
    template:
      "@include(\u00a0'z.nbsp') @include('z.ls'\u2028) @include(\ufeff'z.bom') @includeWhen($c, \v'z.vt') @include(\f'z.ff') @include('z.after')",
    views: ['z.after'],
    components: [],
    validPhp: false,
  },
  {
    name: 'arguments padded with tabs and line breaks',
    template: "@include(\t'z.tab'\n) @include(\r\n'z.crlf')",
    views: ['z.crlf', 'z.tab'],
    components: [],
    validPhp: true,
  },
  {
    name: 'array( split from its parenthesis by a vertical tab, a form feed, a newline',
    template:
      "@includeFirst(array\v('z.vt')) @includeFirst(array\f('z.ff')) @includeFirst(array\n('z.nl'))",
    views: ['z.nl'],
    components: [],
    validPhp: false,
  },
  {
    // Compiled PHP passes php -l: `array\u00a0(...)` is a call to the function
    // `array<U+00A0>`, so PHP 8.6 stops at runtime with "Call to undefined
    // function array\u00a0()" and nothing renders. A plain `array (` (space,
    // tab) is the array literal.
    name: 'array( split from its parenthesis by a no-break space, a space, a tab',
    template:
      "@includeFirst(array\u00a0('z.nbsp')) @includeFirst(array ('z.sp')) @includeFirst(array\t('z.tab'))",
    views: ['z.sp', 'z.tab'],
    components: [],
    validPhp: true,
  },
  {
    name: 'unquoted value ending in a backslash before a space',
    template: "<x-a b=c\\ d /> @include('z.after')",
    views: [],
    components: ['a'],
    validPhp: false,
  },
  {
    name: 'unquoted value with a backslash and a no-break space (one value)',
    template: "<x-a b=c\\\u00a0d /> @include('z.after')",
    views: ['z.after'],
    components: ['a'],
    validPhp: true,
  },
  {
    name: 'unquoted value with a backslash and a vertical tab (two attributes)',
    template: "<x-a b=c\\\vd /> @include('z.after')",
    views: [],
    components: ['a'],
    validPhp: false,
  },
  {
    name: 'attribute bag without whitespace before it is an echo, whose quote stays open',
    template: "<x-a b=\"x{{ $attributes ' }}\" /> @include('z.after')",
    views: [],
    components: ['a'],
    validPhp: false,
  },
  {
    name: 'attribute bag opened with a no-break space is an echo too',
    template: "<x-a b=\"x {{\u00a0$attributes ' }}\" /> @include('z.after')",
    views: [],
    components: ['a'],
    validPhp: false,
  },
  {
    name: 'echo with a stray quote in an attribute',
    template: "<x-a b=\"{{ $v ' }}\" /> @include('z.after')",
    views: [],
    components: ['a'],
    validPhp: false,
  },
  {
    name: 'a repeated attribute keeps its last value',
    template: '<x-a b="x" b=c\\ /> @include(\'z.after\')',
    views: [],
    components: ['a'],
    validPhp: false,
  },
];

describe('extractBladeViewReferences matches the compiled template', () => {
  it.each(COMPILER_CHECKED)('$name (valid PHP: $validPhp)', ({ template, views, components }) => {
    const result = extractBladeViewReferences(template);
    expect([...new Set(result.views)].sort()).toEqual(views);
    expect([...new Set(result.components)].sort()).toEqual(components);
  });
});

describe('extractBladeViewReferences on adversarial templates', () => {
  it('matches a tag with tens of thousands of attributes without overflowing the stack', () => {
    const template = `<x-a ${'k '.repeat(20_000)}/> @include('z.after')`;
    const result = extractBladeViewReferences(template);
    expect(result).toEqual({ views: ['z.after'], components: ['a'] });
  });

  it('matches a slot name with tens of thousands of dashed words without overflowing the stack', () => {
    const template = `<x-slot:a${'-b'.repeat(20_000)}>@include('z.in')</x-slot>`;
    expect(extractBladeViewReferences(template).views).toEqual(['z.in']);
  });

  it.each([
    ['unclosed @class(', '@class(', 8_000],
    ['unclosed @php blocks', '@php ', 20_000],
    ['unclosed @verbatim blocks', '@verbatim ', 20_000],
    ['unclosed comments', '{{-- ', 20_000],
    ['@a(( ) pairs that never close', '@a(( ) ', 8_000],
    ['@include( with an open string', "@include('a.b' ", 8_000],
    ['@extends( footers whose list never closes', '@extends(( ) ', 4_000],
    ['@extendsFirst([ arrays that never close', '@extendsFirst([() ', 4_000],
    ['<x-a @class( tags', '<x-a @class(', 8_000],
  ])('reads a run of %s in linear time', (_name, piece, count) => {
    const started = performance.now();
    expect(extractBladeViewReferences(piece.repeat(count)).views).toEqual([]);
    expect(performance.now() - started).toBeLessThan(3_000);
  });

  it('finds the end of attribute-bag candidates in linear time', () => {
    const bags = '{{ $attributes '.repeat(40_000);
    const started = performance.now();
    const result = extractBladeViewReferences(`<x-a b="${bags}" /> @include('z.bags')`);
    expect(result).toEqual({ views: ['z.bags'], components: ['a'] });
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
