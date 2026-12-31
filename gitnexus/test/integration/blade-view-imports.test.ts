/**
 * End-to-end coverage of Blade view-to-view links (#1853).
 *
 * Runs the full ingestion pipeline on a small Laravel view tree and checks the
 * IMPORTS edges the blade phase adds between Blade File nodes, and from PHP
 * code to the views it renders.
 *
 * Fixture: `test/fixtures/blade-view-app/`.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import path from 'node:path';
import { runPipelineFromRepo } from '../../src/core/ingestion/pipeline.js';
import {
  BLADE_VIEW_REFERENCE_REASON,
  BLADE_VIEW_RENDER_REASON,
} from '../../src/core/ingestion/languages/php/query-provider.js';
import type { PipelineResult } from '../../src/types/pipeline.js';

const FIXTURE = path.resolve(__dirname, '..', 'fixtures', 'blade-view-app');
const VIEWS = 'resources/views';

describe('Blade view imports — ingestion pipeline (#1853)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(FIXTURE, () => {}, {});
  }, 60_000);

  function bladeLinks(): string[] {
    const links: string[] = [];
    result.graph.forEachRelationship((rel) => {
      if (rel.type !== 'IMPORTS' || rel.reason !== BLADE_VIEW_REFERENCE_REASON) return;
      const source = result.graph.getNode(rel.sourceId)?.properties.filePath;
      const target = result.graph.getNode(rel.targetId)?.properties.filePath;
      links.push(`${source} -> ${target}`);
    });
    return links.sort();
  }

  it('links each view to the layouts, partials, and components it uses', () => {
    expect(bladeLinks()).toEqual(
      [
        `${VIEWS}/layouts/app.blade.php -> ${VIEWS}/partials/nav.blade.php`,
        `${VIEWS}/posts/index.blade.php -> ${VIEWS}/components/alert.blade.php`,
        `${VIEWS}/posts/index.blade.php -> ${VIEWS}/components/forms/input/index.blade.php`,
        `${VIEWS}/posts/index.blade.php -> ${VIEWS}/layouts/app.blade.php`,
        `${VIEWS}/posts/index.blade.php -> ${VIEWS}/partials/promo.blade.php`,
        `${VIEWS}/posts/index.blade.php -> ${VIEWS}/posts/row.blade.php`,
        // archive: <x-card> via card/card.blade.php, <x-badge> via its class
        // component, the layout, the real @includeWhen view, and both @each
        // views (item and empty).
        // Not linked: <x-mail::message> (a package component, though a local
        // components/mail.blade.php exists), the anonymous badge view (the
        // class wins), and partials.promo inside a quoted @section argument,
        // inside @php, and inside a PHP comment.
        `${VIEWS}/posts/archive.blade.php -> app/View/Components/Badge.php`,
        `${VIEWS}/posts/archive.blade.php -> ${VIEWS}/components/card/card.blade.php`,
        `${VIEWS}/posts/archive.blade.php -> ${VIEWS}/layouts/app.blade.php`,
        `${VIEWS}/posts/archive.blade.php -> ${VIEWS}/partials/nav.blade.php`,
        `${VIEWS}/posts/archive.blade.php -> ${VIEWS}/posts/empty.blade.php`,
        `${VIEWS}/posts/archive.blade.php -> ${VIEWS}/posts/row.blade.php`,
        // show: <x-alert /> inside its raw-PHP section, which Blade compiles
        // before PHP runs. Not linked: partials.nav in the nowdoc there, as
        // directives compile only outside raw PHP.
        `${VIEWS}/posts/show.blade.php -> ${VIEWS}/components/alert.blade.php`,
        `${VIEWS}/posts/show.blade.php -> ${VIEWS}/layouts/app.blade.php`,
        `${VIEWS}/posts/show.blade.php -> ${VIEWS}/partials/promo.blade.php`,
      ].sort(),
    );
  });

  function renderLinks(): string[] {
    const links: string[] = [];
    result.graph.forEachRelationship((rel) => {
      if (rel.type !== 'IMPORTS' || rel.reason !== BLADE_VIEW_RENDER_REASON) return;
      const source = result.graph.getNode(rel.sourceId);
      const target = result.graph.getNode(rel.targetId)?.properties.filePath;
      links.push(
        `${source?.label}:${source?.properties.filePath}:${source?.properties.name} -> ${target}`,
      );
    });
    return links.sort();
  }

  it('links the rendering method (or the file, outside any method) to the view', () => {
    const controller = 'app/Http/Controllers/PostController.php';
    expect(renderLinks()).toEqual(
      [
        // view() and View::make(); errors.404 has no file and view($name) is dynamic.
        `Method:${controller}:index -> ${VIEWS}/posts/index.blade.php`,
        `Method:${controller}:show -> ${VIEWS}/posts/show.blade.php`,
        // render() is `use function view as render`: the global helper.
        `Method:${controller}:aliased -> ${VIEWS}/posts/row.blade.php`,
        // view("posts\x2eempty"): the escape decodes to posts.empty.
        `Method:${controller}:escaped -> ${VIEWS}/posts/empty.blade.php`,
        // view(data: …, view: 'posts.row'): PHP binds the named $view argument.
        `Method:${controller}:named -> ${VIEWS}/posts/row.blade.php`,
        // Route::view at file scope: no enclosing method, so the file renders it.
        `File:routes/web.php:web.php -> ${VIEWS}/partials/promo.blade.php`,
        // ReportController: only the fully qualified \view(); its unqualified
        // view() and response() call App\Http\Admin functions (helpers.php).
        `Method:app/Http/Admin/ReportController.php:legacy -> ${VIEWS}/posts/archive.blade.php`,
        // The Badge class component renders its own view.
        `Method:app/View/Components/Badge.php:render -> ${VIEWS}/components/badge.blade.php`,
      ].sort(),
    );
  });

  it('adds no render edge when a project function in the namespace shadows the helper', () => {
    // app/Support/helpers.php declares App\Http\Admin\view and \response, so PHP
    // calls those from ReportController instead of Laravel's global helpers.
    const report = renderLinks().filter((l) => l.includes('ReportController.php'));
    expect(report.some((l) => l.includes(':index ->'))).toBe(false);
    expect(report.some((l) => l.includes(':show ->'))).toBe(false);
  });

  it('adds no edge for package components, shadowed anonymous views, quoted directives, PHP blocks, or commented-out arguments', () => {
    const archive = bladeLinks().filter((l) => l.startsWith(`${VIEWS}/posts/archive.blade.php`));
    expect(archive.some((l) => l.endsWith('components/mail.blade.php'))).toBe(false);
    expect(archive.some((l) => l.endsWith('components/badge.blade.php'))).toBe(false);
    expect(archive.some((l) => l.endsWith('partials/promo.blade.php'))).toBe(false);
  });

  it('keeps Blade templates out of PHP symbol extraction', () => {
    const bladeSymbols: string[] = [];
    result.graph.forEachNode((node) => {
      const filePath = String(node.properties.filePath ?? '');
      if (node.label !== 'File' && node.label !== 'Folder' && filePath.endsWith('.blade.php')) {
        bladeSymbols.push(`${node.label}:${node.properties.name}`);
      }
    });
    expect(bladeSymbols).toEqual([]);
  });
});

/** Render edges of a whole pipeline run, as `<source label>:<file> -> <view file>`. */
const renderEdges = (result: PipelineResult): string[] => {
  const links: string[] = [];
  result.graph.forEachRelationship((rel) => {
    if (rel.type !== 'IMPORTS' || rel.reason !== BLADE_VIEW_RENDER_REASON) return;
    const source = result.graph.getNode(rel.sourceId);
    const target = result.graph.getNode(rel.targetId)?.properties.filePath;
    links.push(`${source?.label}:${source?.properties.filePath} -> ${target}`);
  });
  return links.sort();
};

/** Files that declare a Function node named `name`. */
const functionFiles = (result: PipelineResult, name: string): string[] => {
  const files: string[] = [];
  result.graph.forEachNode((node) => {
    if (node.label === 'Function' && node.properties.name === name) {
      files.push(String(node.properties.filePath));
    }
  });
  return files.sort();
};

describe('Blade render links and global view() declarations', () => {
  const fixture = (name: string) => path.resolve(__dirname, '..', 'fixtures', name);

  it('adds no render edge when the project redeclares the global view()', async () => {
    // app/helpers.php declares a global view(), so HomeController's view('home') calls it.
    const result = await runPipelineFromRepo(fixture('blade-helper-override-app'), () => {}, {});
    expect(functionFiles(result, 'view')).toEqual(['app/helpers.php']);
    expect(renderEdges(result)).toEqual([]);
  }, 60_000);

  it("keeps the render edge despite Laravel's own helper and a JavaScript view()", async () => {
    // .gitnexusignore un-ignores vendor/, so Laravel's helpers.php is indexed too.
    const result = await runPipelineFromRepo(fixture('blade-vendor-helpers-app'), () => {}, {});
    expect(functionFiles(result, 'view')).toEqual([
      'resources/js/app.js',
      'vendor/laravel/framework/src/Illuminate/Foundation/helpers.php',
    ]);
    expect(renderEdges(result)).toEqual([
      `Method:app/Http/Controllers/HomeController.php -> ${VIEWS}/home.blade.php`,
    ]);
  }, 60_000);

  it('lets a view() declared in one app shadow only that app', async () => {
    // apps/admin and apps/shop are separate Laravel apps (each has `artisan`).
    // Only admin declares and loads its own view(), so shop's view('home')
    // still renders shop's view, and admin's does not render.
    const result = await runPipelineFromRepo(fixture('blade-separate-apps'), () => {}, {});
    expect(functionFiles(result, 'view')).toEqual(['apps/admin/app/helpers.php']);
    expect(renderEdges(result)).toEqual([
      `Method:apps/shop/app/Http/Controllers/HomeController.php -> apps/shop/${VIEWS}/home.blade.php`,
    ]);
  }, 60_000);
});
