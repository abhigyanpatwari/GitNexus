/**
 * Probe a unique binding from every source in a sibling file. The compiler
 * resolves exactly the declarations visible outside their own source files.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isExpressionStatement, isIdentifier } from 'typescript/unstable/ast';
import { API } from 'typescript/unstable/sync';
import {
  javascriptProvider,
  typescriptProvider,
} from '../../../../../dist/core/ingestion/languages/typescript.js';
import { topLevelDeclarationsAreProgramGlobal } from '../../../../../dist/core/ingestion/languages/typescript/module-exports.js';
import { loadTsconfigIndex } from '../../../../../dist/core/ingestion/languages/typescript/tsconfig.js';
import { loadNodeWorkspacePackages } from '../../../../../dist/core/ingestion/languages/typescript/workspace-packages.js';
import { extractParsedFile } from '../../../../../dist/core/ingestion/scope-extractor-bridge.js';
import { cleanupTempDirSync, describe, it, writeFixtureRepo } from '../../../support/fixtures.js';

const extensions = ['js', 'jsx', 'cjs', 'mjs', 'ts', 'tsx', 'cts', 'mts'];
const commonJsForms = [
  'const e = exports; void e;',
  'const t = typeof module; void t;',
  'const m = module; void m;',
  'const r = require; void r;',
  'console.log(module.exports);',
  'const y = exports.x; void y;',
  'module.exports.foo();',
  "const w = require.resolve('x'); void w;",
  'const u = typeof require; void u;',
  'exports.x++;',
  'const o = { module: 1, exports: 2 }; void o;',
  "function f() { require('x'); }",
  'function f() { module.exports = 1; }',
  'exports.x = 1;',
  "require('x').y();",
  'module.exports.z = 1;',
  'function f(exports) { exports.x = 1; }',
  "if (false) { require('x'); }",
  'const q = require(x); void q;',
  'module.exports = module.exports || {};',
  "const { a } = require('x'); void a;",
  "function f(require) { require('x'); }",
  "exports['x'] = 1;",
  "module['exports'] = 1;",
  "Object.defineProperty(exports, 'x', { value: 1 });",
  '(function () { exports.x = 1; })();',
  'const e = exports; void e; exports.y = 2;',
  'module[exports] = 1;',
  'module[`exports`] = 1;',
  "module['ex\\x70orts'] = 1;",
  'module.exports[key] = 1;',
  'exports[1] = 1;',
  'exports[key] = 1;',
  'exports[`a${key}`] = 1;',
  "require(/* hint */ 'x');",
  'require();',
  "require('x', 'y');",
  "Object . defineProperty(exports, 'x', {});",
  'Object.defineProperty(exports);',
  'Object.defineProperty(exports, key, {});',
  "Object.defineProperty(module.exports, 'x', {});",
  "Object.defineProperty(exports, 'x', {}, 10);",
];

function sourceCases() {
  const files: Record<string, string> = {};
  let index = 0;
  function add(ext: string, prefix = '') {
    const declaration = ext.startsWith('d.')
      ? `declare const local${index}: number;`
      : `const local${index} = 1;`;
    files[`source${index}.${ext}`] = `${prefix}\n${declaration}`;
    index++;
  }
  for (const ext of [...extensions, 'd.ts', 'd.cts', 'd.mts']) add(ext);
  for (const ext of ['jsx', 'tsx']) add(ext, 'const element = <div />;');
  for (const ext of extensions) {
    add(ext, "require('./dep.js');");
    add(ext, 'module.exports = {};');
    add(ext, 'export {};');
    add(ext, 'void import.meta.url;');
  }
  for (const ext of ['js', 'ts']) {
    add(ext, "import './dep.js';");
    add(ext, "import('./dep.js');");
    add(ext, 'export const marker = 1;');
    for (const form of commonJsForms) add(ext, form);
  }
  return files;
}

function compilerGlobals(root: string, files: string[]) {
  const config = path.join(root, 'tsconfig.json');
  const api = new API({ cwd: root });
  try {
    const project = api.updateSnapshot({ openProjects: [config] }).getProject(config);
    assert.ok(project);
    const probe = project.program.getSourceFile(path.join(root, 'probe.ts'));
    assert.ok(probe);
    assert.equal(probe.statements.length, files.length);
    const globals = new Set<string>();
    for (const [index, statement] of probe.statements.entries()) {
      assert.ok(isExpressionStatement(statement) && isIdentifier(statement.expression));
      const symbol = project.checker.getSymbolAtLocation(statement.expression);
      const source = symbol?.valueDeclaration?.resolve(project).getSourceFile().fileName;
      if (source === undefined) continue;
      assert.equal(path.basename(source), files[index]);
      globals.add(files[index]);
    }
    return globals;
  } finally {
    api.close();
  }
}

function parseSource(file: string, source: string) {
  const provider = /\.[cm]?jsx?$/.test(file) ? javascriptProvider : typescriptProvider;
  const parsed = extractParsedFile(provider, source, file);
  assert.ok(parsed, `expected scope captures for ${file}`);
  return { ...parsed, captureSideChannel: provider.collectCaptureSideChannel?.(file) };
}

const projects = [
  { module: 'commonjs' },
  { module: 'commonjs', packageType: 'commonjs' },
  { module: 'nodenext', packageType: 'commonjs', moduleDetection: 'auto' },
  { module: 'commonjs', packageType: 'module' },
  { module: 'esnext', packageType: 'module', moduleResolution: 'bundler' },
  { module: 'nodenext', packageType: 'module' },
  { module: 'nodenext', packageType: 'module', moduleDetection: 'auto' },
  { module: 'nodenext', packageType: 'commonjs' },
  { module: 'commonjs', moduleDetection: 'force' },
  { module: 'commonjs', moduleDetection: 'legacy' },
  { module: 'nodenext', packageType: 'module', moduleDetection: 'legacy' },
  { module: 'commonjs', moduleDetection: 'auto', jsx: 'react-jsx' },
  { module: 'commonjs', moduleDetection: 'auto', jsx: 'preserve' },
];

describe('program-global declarations across files', () => {
  const sources = sourceCases();
  const files = Object.keys(sources);
  for (const settings of projects) {
    it(`matches compiler visibility for ${JSON.stringify(settings)}`, async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-global-probe-'));
      try {
        const { packageType, ...options } = settings;
        writeFixtureRepo(root, {
          ...sources,
          'probe.ts': files.map((_, i) => `local${i};`).join('\n'),
          'tsconfig.json': JSON.stringify({
            files: [...files, 'probe.ts'],
            compilerOptions: {
              allowJs: true,
              checkJs: true,
              noEmit: true,
              strict: true,
              types: [],
              ...options,
            },
          }),
          ...(packageType && {
            'package.json': JSON.stringify({ name: 'app', type: packageType }),
          }),
        });
        const globals = compilerGlobals(root, files);
        const config = {
          tsconfigs: await loadTsconfigIndex(root),
          nodeWorkspacePackages: await loadNodeWorkspacePackages(root),
        };
        for (const [file, source] of Object.entries(sources)) {
          // Node's explicit ES module package boundary takes precedence for JavaScript.
          const esm = packageType === 'module' && /\.jsx?$/.test(file);
          assert.equal(
            topLevelDeclarationsAreProgramGlobal(parseSource(file, source), config),
            !esm && globals.has(file),
            `${file}\n${source}`,
          );
        }
      } finally {
        cleanupTempDirSync(root);
      }
    });
  }

  it('requires a marked script and treats Vue components as modules', () => {
    const script = parseSource('plain.ts', 'const local = 1;');
    assert.equal(topLevelDeclarationsAreProgramGlobal(script), true);
    assert.equal(
      topLevelDeclarationsAreProgramGlobal({ ...script, captureSideChannel: undefined }),
      false,
    );
    for (const filePath of ['Local.vue', 'Local.VUE', 'Local.Vue', 'plain.mts']) {
      assert.equal(topLevelDeclarationsAreProgramGlobal({ ...script, filePath }), false, filePath);
    }
  });
});
