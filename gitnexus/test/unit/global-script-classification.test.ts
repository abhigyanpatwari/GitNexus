/**
 * One classification of "global script or module" for the property-dispatch
 * pass, shared by the TypeScript, JavaScript and Vue resolvers.
 *
 * Every row's expectation was taken from running `tsc` 7.0.2 (strict, allowJs,
 * checkJs) on two files: a top-level `const Promise = { all() {...} }` is a
 * redeclaration of the library's `Promise` (TS2451) exactly when the compiler
 * reads the file as a global script. The row name quotes that result. A
 * JavaScript row with a fourth cell differs from tsc on purpose: Node loads the
 * `.js` file of a `"type": "module"` package as an ES module, and the table
 * follows Node there (Node itself never shares a top-level `const` between files:
 * with two files loaded by `require` or `import`, `Promise.all` in the second
 * is always the built-in; only `vm.runInThisContext` of a `var` shares it).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ParsedFile } from 'gitnexus-shared';
import {
  javascriptProvider,
  typescriptProvider,
} from '../../src/core/ingestion/languages/typescript.js';
import { extractParsedFile } from '../../src/core/ingestion/scope-extractor-bridge.js';
import { loadTsconfigIndex } from '../../src/core/ingestion/languages/typescript/tsconfig.js';
import { loadNodeWorkspacePackages } from '../../src/core/ingestion/languages/typescript/workspace-packages.js';
import { topLevelDeclarationsAreProgramGlobal } from '../../src/core/ingestion/languages/typescript/module-exports.js';

const DECLARATION = "const Promise = { all() { return 'user'; } };";
const SOURCES: Record<string, string> = {
  none: DECLARATION,
  import: `import { m } from './dep.js'; void m;\n${DECLARATION}`,
  export: `export const marker = 1;\n${DECLARATION}`,
  'export{}': `export {};\n${DECLARATION}`,
  require: `const dep = require('./dep.js'); void dep;\n${DECLARATION}`,
  'module.exports': `module.exports = {};\n${DECLARATION}`,
  'import.meta': `const u = import.meta.url; void u;\n${DECLARATION}`,
  'dynamic-import': `import('./dep.js');\n${DECLARATION}`,
  jsx: `const e = <div />; void e;\n${DECLARATION}`,
};
const DECLARATION_FILE = 'declare const Promise: { all(): string };';

/** `[extension, content, tsc says global script, expected when it differs from tsc]`. */
type Row = readonly [string, string, boolean, boolean?];
interface Group {
  readonly name: string;
  readonly packageType?: 'module' | 'commonjs';
  readonly options: Record<string, string>;
  readonly rows: readonly Row[];
}

const GROUPS: readonly Group[] = [
  {
    name: 'no package.json, module commonjs',
    options: { module: 'commonjs' },
    rows: [
      ['js', 'none', true],
      ['js', 'require', false],
      ['js', 'module.exports', false],
      ['js', 'export{}', false],
      ['js', 'import.meta', false],
      ['cjs', 'none', false],
      ['cjs', 'require', false],
      ['cjs', 'module.exports', false],
      ['cjs', 'export{}', false],
      ['cjs', 'import.meta', false],
      ['mjs', 'none', false],
      ['mjs', 'require', false],
      ['mjs', 'module.exports', false],
      ['mjs', 'export{}', false],
      ['mjs', 'import.meta', false],
      ['jsx', 'none', true],
      ['jsx', 'require', false],
      ['jsx', 'module.exports', false],
      ['jsx', 'export{}', false],
      ['jsx', 'import.meta', false],
      ['ts', 'none', true],
      ['ts', 'require', true],
      ['ts', 'module.exports', true],
      ['ts', 'export{}', false],
      ['ts', 'import.meta', false],
      ['cts', 'none', false],
      ['cts', 'require', false],
      ['cts', 'module.exports', false],
      ['cts', 'export{}', false],
      ['cts', 'import.meta', false],
      ['mts', 'none', false],
      ['mts', 'require', false],
      ['mts', 'module.exports', false],
      ['mts', 'export{}', false],
      ['mts', 'import.meta', false],
      ['tsx', 'none', true],
      ['tsx', 'require', true],
      ['tsx', 'module.exports', true],
      ['tsx', 'export{}', false],
      ['tsx', 'import.meta', false],
      ['js', 'dynamic-import', true],
      ['ts', 'dynamic-import', true],
      ['jsx', 'jsx', true],
      ['tsx', 'jsx', true],
      ['d.ts', 'none', true],
      ['d.mts', 'none', true],
      ['d.cts', 'none', true],
      ['ts', 'import', false],
      ['js', 'import', false],
      ['ts', 'export', false],
      ['js', 'export', false],
    ],
  },
  {
    name: '"type": "commonjs", module commonjs',
    packageType: 'commonjs',
    options: { module: 'commonjs' },
    rows: [
      ['js', 'none', true],
      ['jsx', 'none', true],
      ['ts', 'none', true],
      ['tsx', 'none', true],
      ['cjs', 'none', false],
      ['mjs', 'none', false],
    ],
  },
  {
    name: '"type": "commonjs", module nodenext, moduleDetection auto',
    packageType: 'commonjs',
    options: { module: 'nodenext', moduleDetection: 'auto' },
    rows: [
      ['js', 'none', true],
      ['ts', 'none', true],
      ['tsx', 'none', true],
      ['cjs', 'none', false],
      ['mts', 'none', false],
    ],
  },
  {
    name: '"type": "module", module commonjs',
    packageType: 'module',
    options: { module: 'commonjs' },
    rows: [
      ['js', 'none', true, false], // tsc: script (TS2451); Node: ES module (type module)
      ['jsx', 'none', true, false], // tsc: script (TS2451); Node: ES module (type module)
      ['ts', 'none', true],
      ['tsx', 'none', true],
      ['cjs', 'none', false],
      ['mjs', 'none', false],
      ['js', 'require', false],
    ],
  },
  {
    name: '"type": "module", module esnext',
    packageType: 'module',
    options: { module: 'esnext', moduleResolution: 'bundler' },
    rows: [
      ['js', 'none', true, false], // tsc: script (TS2451); Node: ES module (type module)
      ['ts', 'none', true],
      ['d.ts', 'none', true],
    ],
  },
  {
    name: '"type": "module", module nodenext (moduleDetection defaults to force)',
    packageType: 'module',
    options: { module: 'nodenext' },
    rows: [
      ['js', 'none', false],
      ['ts', 'none', false],
      ['tsx', 'none', false],
      ['cjs', 'none', false],
      ['d.ts', 'none', true],
    ],
  },
  {
    name: '"type": "module", module nodenext, moduleDetection auto',
    packageType: 'module',
    options: { module: 'nodenext', moduleDetection: 'auto' },
    rows: [
      ['js', 'none', false],
      ['ts', 'none', false],
      ['tsx', 'none', false],
      ['jsx', 'none', false],
      ['cts', 'none', false],
    ],
  },
  {
    name: '"type": "commonjs", module nodenext, moduleDetection absent',
    packageType: 'commonjs',
    options: { module: 'nodenext' },
    rows: [
      ['js', 'none', false],
      ['ts', 'none', false],
    ],
  },
  {
    name: 'moduleDetection force, module commonjs',
    options: { module: 'commonjs', moduleDetection: 'force' },
    rows: [
      ['js', 'none', false],
      ['jsx', 'none', false],
      ['ts', 'none', false],
      ['tsx', 'none', false],
      ['cjs', 'none', false],
      ['cts', 'none', false],
      ['ts', 'require', false],
      ['d.ts', 'none', true],
    ],
  },
  {
    name: 'moduleDetection legacy, module commonjs',
    options: { module: 'commonjs', moduleDetection: 'legacy' },
    rows: [
      ['js', 'none', true],
      ['cjs', 'none', true],
      ['mjs', 'none', true],
      ['ts', 'none', true],
      ['cts', 'none', true],
      ['mts', 'none', true],
      ['js', 'require', false],
      ['ts', 'import', false],
    ],
  },
  {
    name: 'moduleDetection legacy, "type": "module", module nodenext',
    packageType: 'module',
    options: { module: 'nodenext', moduleDetection: 'legacy' },
    rows: [
      ['js', 'none', true, false], // tsc: script (TS2451); Node: ES module (type module)
      ['ts', 'none', true],
      ['mts', 'none', true],
    ],
  },
  {
    name: 'jsx react-jsx, moduleDetection auto',
    options: { module: 'commonjs', moduleDetection: 'auto', jsx: 'react-jsx' },
    rows: [
      ['tsx', 'jsx', false],
      ['jsx', 'jsx', false],
      ['tsx', 'none', true],
      ['jsx', 'none', true],
      ['ts', 'none', true],
    ],
  },
  {
    name: 'jsx preserve, moduleDetection auto',
    options: { module: 'commonjs', moduleDetection: 'auto', jsx: 'preserve' },
    rows: [
      ['tsx', 'jsx', true],
      ['jsx', 'jsx', true],
    ],
  },
];

function parse(ext: string, content: string): ParsedFile {
  return parseSource(ext, ext.startsWith('d.') ? DECLARATION_FILE : SOURCES[content]);
}

function parseSource(ext: string, source: string): ParsedFile {
  const provider = /^[cm]?jsx?$/.test(ext) ? javascriptProvider : typescriptProvider;
  const filePath = `case.${ext}`;
  const parsed = extractParsedFile(provider, source, filePath);
  if (parsed === undefined) throw new Error(`cannot parse ${filePath}`);
  return { ...parsed, captureSideChannel: provider.collectCaptureSideChannel?.(filePath) };
}

describe.each(GROUPS)('global script or module: $name', ({ packageType, options, rows }) => {
  let repoDir = '';
  let resolutionConfig: unknown;

  beforeAll(async () => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-global-script-class-'));
    if (packageType !== undefined)
      fs.writeFileSync(
        path.join(repoDir, 'package.json'),
        JSON.stringify({ name: 'case-package', type: packageType }),
      );
    fs.writeFileSync(
      path.join(repoDir, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { allowJs: true, ...options } }),
    );
    resolutionConfig = {
      tsconfigs: await loadTsconfigIndex(repoDir),
      nodeWorkspacePackages: await loadNodeWorkspacePackages(repoDir),
    };
  });

  afterAll(() => {
    fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it.each(rows.map(([ext, content, tsc, expected]) => ({ ext, content, tsc, expected })))(
    '.$ext with $content: tsc reads a global script = $tsc',
    ({ ext, content, tsc, expected }) => {
      const file = parse(ext, content);
      expect(topLevelDeclarationsAreProgramGlobal(file, resolutionConfig)).toBe(expected ?? tsc);
    },
  );
});

/**
 * What makes tsc 7.0.2 read a `.js` file with no import or export as a CommonJS
 * module (default options, no package.json): a `require(x)` call, an assignment
 * to `exports` or `module.exports`, or `Object.defineProperty(exports, ...)`,
 * anywhere in the file, even where a parameter shadows the name. A bare read
 * of `exports`, `module` or `require` leaves the file a script. The line
 * before the declaration is the shape; the cell is `true` when tsc reports
 * TS2451 for the declaration (a global script).
 */
const COMMONJS_SHAPES: readonly (readonly [string, boolean])[] = [
  ['const e = exports; void e;', true],
  ['const t = typeof module; void t;', true],
  ['const m = module; void m;', true],
  ['const r = require; void r;', true],
  ['console.log(module.exports);', true],
  ['const y = exports.x; void y;', true],
  ['module.exports.foo();', true],
  ["const w = require.resolve('x'); void w;", true],
  ['const u = typeof require; void u;', true],
  ['exports.x++;', true],
  ['const o = { module: 1, exports: 2 }; void o;', true],
  ["function f() { require('x'); }", false],
  ['function f() { module.exports = 1; }', false],
  ['exports.x = 1;', false],
  ["require('x').y();", false],
  ['module.exports.z = 1;', false],
  ['function f(exports) { exports.x = 1; }', false],
  ["if (false) { require('x'); }", false],
  ['const q = require(x); void q;', false],
  ['module.exports = module.exports || {};', false],
  ["const { a } = require('x'); void a;", false],
  ["function f(require) { require('x'); }", false],
  ["exports['x'] = 1;", false],
  ["module['exports'] = 1;", false],
  ["Object.defineProperty(exports, 'x', { value: 1 });", false],
  ['(function () { exports.x = 1; })();', false],
  ['const e = exports; void e; exports.y = 2;', false],
];

describe('global script or module: what tsc reads as CommonJS in a .js file', () => {
  it.each(COMMONJS_SHAPES)('%s: tsc reads a global script = %s', (shape, tsc) => {
    const file = parseSource('js', `${shape}\n${DECLARATION}`);
    expect(topLevelDeclarationsAreProgramGlobal(file, undefined)).toBe(tsc);
  });

  it('reads the same shapes in a .ts file as a script (tsc ignores CommonJS there)', () => {
    const shapes = COMMONJS_SHAPES.filter(([, tsc]) => !tsc).map(([shape]) => shape);
    for (const shape of shapes) {
      const file = parseSource('ts', `${shape}\n${DECLARATION}`);
      expect(topLevelDeclarationsAreProgramGlobal(file, undefined), shape).toBe(true);
    }
  });
});

describe('global script or module: files that are not .js or .ts sources', () => {
  // vue-tsc is not installed here, so this row is not a tsc result: a `<script>`
  // of a single-file component is compiled into an ES module whatever it holds.
  it.each(['Local.vue', 'Local.VUE'])('a marked %s is never a global script', (filePath) => {
    const file = {
      filePath,
      captureSideChannel: { kind: 'typescript-declarations', scriptUnlessConfigured: true },
    } as unknown as ParsedFile;
    expect(topLevelDeclarationsAreProgramGlobal(file, undefined)).toBe(false);
  });

  it('a file the capture did not mark is a module', () => {
    const file = { filePath: 'plain.js', captureSideChannel: undefined } as unknown as ParsedFile;
    expect(topLevelDeclarationsAreProgramGlobal(file, undefined)).toBe(false);
  });

  it('answers without the resolver configuration from the compiler default (auto)', () => {
    expect(topLevelDeclarationsAreProgramGlobal(parse('ts', 'none'), undefined)).toBe(true);
    expect(topLevelDeclarationsAreProgramGlobal(parse('mts', 'none'), undefined)).toBe(false);
  });
});
