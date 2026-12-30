import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';

const project = {
  'package.json': JSON.stringify({
    type: 'module',
    optionalDependencies: { 'chokidar-v6': 'npm:chokidar@^6.0.0' },
  }),
  'tsconfig.json': JSON.stringify({
    compilerOptions: {
      module: 'nodenext',
      noEmit: true,
      allowImportingTsExtensions: true,
      resolveJsonModule: true,
      jsx: 'preserve',
      types: [],
    },
    include: ['**/*'],
  }),
};

// Run the compiler and the scanner on the same NodeNext tree, including intentional failures.
const fixture = {
  ...Object.fromEntries(
    ['t', 'v', 'd', 'r', 'i', 'rt', 'ta', 'ti', 'mix', 'n', 'req', 'explicit'].map((name) => [
      `${name}.ts`,
      '',
    ]),
  ),
  'main.ts': `
    import { v } from './v.js';
    import type { T } from './t.js';
    import { type A, type B } from './ti.js';
    import { type C, value } from './mix.js';
    import './n.js';
    export { r } from './r.js';
    export type { RT } from './rt.js';
    export type * from './ta.js';
    import { esm } from './esm.mjs';
    import { cjsm } from './cjsm.cjs';
    import * as dir from './dir/index.js';
    import * as comp from './comp/index.js';
    import 'node:fs';
    import external from 'zod';
    export const lazy = () => import('./d.js');
    export type Inline = import('./i.js').Shape;
    import type Req = require('./req.js');
    import type Bare = require('./bare');
    import type { Amb } from './amb.js';
    import type { E } from './explicit.ts';
    import table from './table.json' with { type: 'json' };
  `,
  'dir/index.ts': '',
  'comp/index.tsx': '',
  'table.json': '{}',
  'bare.ts': 'export type Bare = string;',
  'amb.d.ts': 'export type Amb = string;',
  'decl.d.ts': "export type { V } from './v.js';",
  // Extension substitution and declaration shadowing.
  'esm.mts': '',
  'esm.ts': '',
  'cjsm.cts': '',
  'cjsm.ts': '',
  'pair.ts': '',
  'pair.d.ts': "import type { T } from './t.js';",
  // Only the .mts sibling closes the cycle.
  'core/entry.ts': "import '../neutral/bridge.mjs';",
  'neutral/bridge.mts': "import '../cli/run.js';",
  'neutral/bridge.ts': '',
  'cli/run.ts': "import '../core/entry.js';",
  'core/reach.ts': "import '../utils/hop.js';",
  'utils/hop.ts': "import '../core/inner.js';",
  'core/inner.ts': "import '../utils/far.js';",
  'utils/far.ts': "import '../server/api.js';",
  'server/api.ts': '',
  // Extensionless CommonJS resolution works here, but import() still uses ESM.
  'cjs/use.cts': "import type { B } from './types';\nexport const later = () => import('./types');",
  'cjs/types.ts': 'export type B = string;',
  'broken.ts': `
    import { gone } from './missing.js';
    import { bare } from './v';
    import absent from './absent.json' with { type: 'json' };
  `,
  'computed.ts': `
    export const load = (name: string) => import(name);
    require(first);
    require( /* same target */ first );
    require(second);
  `,
};

export function writeTree(dir: string, files: Record<string, string>) {
  for (const [file, text] of Object.entries(files)) {
    const full = path.join(dir, file);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
}

/** The parent owns the checkout and any symlinks created alongside it. */
export function tempDir(t: TestContext, name = 'case') {
  const parent = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'import-graph-')));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const dir = path.join(parent, name);
  mkdirSync(dir);
  return dir;
}

/** Create a temporary NodeNext project for import checks. The caller removes it after the tests. */
export function writeImportGraphFixture(files: Record<string, string> = fixture): string {
  // tsc prints paths as given. Windows temp directories can have 8.3 short names.
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'import-graph-')));
  try {
    writeTree(root, { ...project, ...files });
    return root;
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

/** Register cleanup at suite scope so a filtered RuleTester run also removes the project. */
export function ruleFixture(after: (cleanup: () => void) => void) {
  const root = writeImportGraphFixture();
  after(() => rmSync(root, { recursive: true, force: true }));
  return { root, options: [{ root }], fixtureFile: (file: string) => path.join(root, file) };
}
