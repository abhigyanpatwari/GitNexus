/**
 * The Vitest scanner fixture (gitnexus/tools/import-graph/import-graph-fixture.ts),
 * written to a temp dir for the boundary rule tests and deleted after them.
 */
import { rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { after } from 'node:test';
import { fileURLToPath } from 'node:url';

const gitnexusDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'gitnexus');
const { tsImport } = createRequire(path.join(gitnexusDir, 'package.json'))('tsx/esm/api');
const fixture = path.join(gitnexusDir, 'tools', 'import-graph', 'import-graph-fixture.ts');
const { writeImportGraphFixture } = await tsImport(fixture, import.meta.url);

/** A fresh fixture root, removed when the calling test file finishes. */
export function useImportGraphFixture() {
  const root = writeImportGraphFixture();
  after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
