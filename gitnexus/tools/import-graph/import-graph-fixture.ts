import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Writes the scanner's fixture tree to a new temp dir and returns its path;
 * the caller deletes it. Used by the Vitest scanner tests.
 */
export function writeImportGraphFixture(): string {
  // The long, canonical form: tsc prints paths as given, and Windows temp dirs can be 8.3 short names.
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'import-graph-')));

  try {
    const write = (file: string, text: string): void => {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), text);
    };
    // Same module mode as gitnexus/package.json, so tsc resolves the fixture as it does src.
    write('package.json', JSON.stringify({ type: 'module' }));
    for (const file of ['t', 'v', 'd', 'r', 'i', 'rt', 'ta', 'ti', 'mix', 'n', 'req', 'explicit'])
      write(`${file}.ts`, '');
    write('dir/index.ts', '');
    write('comp/index.tsx', '');
    write('esm.mts', '');
    // An unrelated `.ts` sibling must not win over the `.mts` that `./esm.mjs` names.
    write('esm.ts', '');
    write('cjsm.cts', '');
    write('cjsm.ts', '');
    // tsc ignores a declaration file whose implementation sits beside it.
    write('pair.ts', '');
    write('pair.d.ts', "import type { T } from './t.js';");
    // An indirect path out of core and a cycle, through an .mjs import whose .mts
    // must win over an unrelated bridge.ts: core -> neutral/bridge.mjs -> cli -> core.
    write('core/entry.ts', "import '../neutral/bridge.mjs';");
    write('neutral/bridge.mts', "import '../cli/run.js';");
    write('neutral/bridge.ts', '');
    write('cli/run.ts', "import '../core/entry.js';");
    // A longer path out of core that passes back through core: core/reach -> utils -> core/inner -> utils -> server.
    write('core/reach.ts', "import '../utils/hop.js';");
    write('utils/hop.ts', "import '../core/inner.js';");
    write('core/inner.ts', "import '../utils/far.js';");
    write('utils/far.ts', "import '../server/api.js';");
    write('server/api.ts', '');
    // CommonJS resolution takes extensionless paths: in a .cts file, and in `import x = require()`.
    // ...but `import()` stays an ESM import there, so its extensionless path does not resolve.
    write(
      'cjs/use.cts',
      "import type { B } from './types';\nexport const later = () => import('./types');",
    );
    write('cjs/types.ts', 'export type B = string;');
    write('bare.ts', 'export type Bare = string;');
    write('amb.d.ts', 'export type Amb = string;');
    write('decl.d.ts', "export type { V } from './v.js';");
    write('table.json', '{}');
    write(
      'main.ts',
      [
        "import { v } from './v.js';",
        "import type { T } from './t.js';",
        "import { type A, type B } from './ti.js';",
        "import { type C, value } from './mix.js';",
        "import './n.js';",
        "export { r } from './r.js';",
        "export type { RT } from './rt.js';",
        "export type * from './ta.js';",
        "import { esm } from './esm.mjs';",
        "import { cjsm } from './cjsm.cjs';",
        "import * as dir from './dir/index.js';",
        "import * as comp from './comp/index.js';",
        "import 'node:fs';",
        "import external from 'zod';",
        "export const lazy = () => import('./d.js');",
        "export type Inline = import('./i.js').Shape;",
        "import type Req = require('./req.js');",
        "import type Bare = require('./bare');",
        "import type { Amb } from './amb.js';",
        "import type { E } from './explicit.ts';",
        "import table from './table.json' with { type: 'json' };",
      ].join('\n'),
    );
    write(
      'broken.ts',
      [
        "import { gone } from './missing.js';",
        "import { bare } from './v';",
        "import absent from './absent.json' with { type: 'json' };",
      ].join('\n'),
    );
    write('computed.ts', 'export const load = (name: string) => import(name);');
    return root;
  } catch (error) {
    // A half-written fixture is no use to anyone; do not leave it behind.
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}
