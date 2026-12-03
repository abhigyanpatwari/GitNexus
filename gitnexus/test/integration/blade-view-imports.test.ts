/**
 * End-to-end coverage of Blade view-to-view links (#1853).
 *
 * Runs the full ingestion pipeline on a small Laravel view tree and checks the
 * IMPORTS edges the blade phase adds between Blade File nodes.
 *
 * Fixture: `test/fixtures/blade-view-app/`.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import path from 'node:path';
import { runPipelineFromRepo } from '../../src/core/ingestion/pipeline.js';
import { BLADE_VIEW_REFERENCE_REASON } from '../../src/core/ingestion/languages/php/query-provider.js';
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
