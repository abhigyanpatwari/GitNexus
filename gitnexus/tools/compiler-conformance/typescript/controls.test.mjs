import { compilerPath } from '../toolchain.mjs';
import { callbackReports } from './callback-publication.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Parser from 'tree-sitter';
import TypeScript from 'tree-sitter-typescript';
import { isFunctionLikeDeclaration, SyntaxKind } from 'typescript/ast';
import { typescriptProvider } from '../../../dist/core/ingestion/languages/typescript.js';
import { extractParsedFile } from '../../../dist/core/ingestion/scope-extractor-bridge.js';
import { runPipelineFromRepo } from '../../../dist/core/ingestion/pipeline.js';
import { HeritageSubstitutions } from '../../../dist/core/ingestion/heritage-substitutions.js';
import {
  checkCommonJsForwarding,
  checkModuleValues,
  checkNativeEsmExports,
  checkNodeModuleFormat,
  emittedDiagnosticCodes,
} from './module-values.mjs';
import { compareCodeUnits, compareReports, compareStringTuples } from '../compare.mjs';
import { compilerReport, sourceRange } from './compiler-report.mjs';
import {
  compareProject,
  executableCallReport,
  compareProjects,
  comparePublishedCalls,
  publishedMethodOwners,
  publishedPropertyAccess,
} from './check.mjs';
import { withWorkspacePackages } from './workspace.mjs';
import diagnostics from './diagnostics.json' with { type: 'json' };

const root = fileURLToPath(
  new URL('../../../test/fixtures/compiler-conformance/typescript-bindings/', import.meta.url),
);
const facts = compilerReport(root);

test(
  'native ESM namespaces and call targets agree with Node in both providers',
  checkNativeEsmExports,
);

test('CommonJS loader calls match the exports of the compiled modules', checkCommonJsForwarding);
// A structural function signature cannot identify which implementation was last
// assigned. Execute tsc's output to obtain the target for each property call.
for (const extension of ['js', 'ts']) {
  test(
    extension + ' assigned property calls match the implementations invoked by Node',
    async () => {
      const dir = mkdtempSync(path.join(tmpdir(), 'gitnexus-assigned-property-'));
      const out = path.join(dir, 'out');
      function declare(binding, valueType = 'typeof first | number') {
        const type = `Record<string, ${valueType}>`;
        return extension === 'ts' ? `${binding}: ${type}` : `/** @type {${type}} */ ${binding}`;
      }
      const orderedLocals = { beforeOverwrite: 'let', beforeVarOverwrite: 'var' };
      const loopType = '{ marker?: number, run?: typeof first } | undefined';
      const loopLocal =
        extension === 'ts' ? `var local: ${loopType}` : `/** @type {${loopType}} */ var local`;
      try {
        writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
        writeFileSync(
          path.join(dir, 'provider.' + extension),
          `export function first() { return first.name; }
export function second() { return second.name; }
${declare('export const api', 'typeof first')} = {};
api.run = first;
`,
        );
        writeFileSync(
          path.join(dir, 'use.' + extension),
          `import { api, first, second } from './provider.js';
export function crossFile() { return api.run(); }
${declare('const shared')} = {};
export function sharedBeforeOverwrite() {
  const alias = shared;
  alias.run = first;
  const observed = alias.run();
  alias.run = second;
  return observed;
}
export function lastWrite() {
  ${declare('const local')} = {};
  local.run = first;
  local.run = second;
  return local.run();
}
${Object.entries(orderedLocals)
  .map(
    ([name, kind]) => `export function ${name}() {
  ${declare(`${kind} local`)} = {};
  local.run = first;
  const observed = local.run();
  local.run = second;
  return observed;
}`,
  )
  .join('\n')}
export function unenteredLoop() {
  while (local?.run?.()) {
    ${loopLocal} = {};
    local.run = first;
  }
}
export function freshLoopObject() {
  let observed;
  for (let i = 0; i < 2; i++) {
    ${loopLocal} = { marker: i };
    observed = local.run?.();
    local.run = first;
  }
  return observed;
}
export function reachableLoopHeader() {
  let initial = true, observed;
  while (initial || ((observed = local?.run?.()), false)) {
    ${loopLocal} = {};
    local.run = first;
    initial = false;
  }
  return observed;
}
export function rebound() {
  ${declare('let local')} = {};
  local.run = first;
  local = {};
  local.run = second;
  return local.run();
}
export function localShadow() {
  ${declare('const api')} = {};
  api.run = second;
  return api.run();
}
export function nonCallable() {
  ${declare('const local')} = {};
  local.run = first;
  local.run = 0;
  // @ts-expect-error TS2349: the last write is non-callable.
  return local.run();
}
`,
        );
        writeFileSync(
          path.join(dir, 'tsconfig.json'),
          JSON.stringify({
            files: ['provider.' + extension, 'use.' + extension],
            compilerOptions: {
              module: 'nodenext',
              target: 'es2022',
              allowJs: true,
              checkJs: true,
              strict: true,
              noEmitOnError: true,
              types: [],
              outDir: out,
            },
          }),
        );
        const { graph } = await runPipelineFromRepo(dir, () => {});
        const cli = compilerPath('tsc');
        execFileSync(process.execPath, [cli, '--project', dir], { stdio: 'inherit' });
        const calls = await import(pathToFileURL(path.join(out, 'use.js')).href);
        const observed = [];
        for (const edge of graph.iterRelationshipsByType('CALLS')) {
          const caller = graph.getNode(edge.sourceId).properties;
          if (caller.filePath !== 'use.' + extension) continue;
          const target = graph.getNode(edge.targetId).properties;
          observed.push([caller.name, target.filePath, target.name]);
        }
        const expected = [
          'crossFile',
          'sharedBeforeOverwrite',
          'lastWrite',
          ...Object.keys(orderedLocals),
          'rebound',
          'localShadow',
          'unenteredLoop',
          'freshLoopObject',
          'reachableLoopHeader',
        ]
          .map((name) => [name, 'provider.' + extension, calls[name]()])
          .filter(([, , target]) => target !== undefined);
        assert.throws(() => calls.nonCallable(), TypeError);
        assert.deepEqual(
          observed.toSorted(compareStringTuples),
          expected.toSorted(compareStringTuples),
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
}
test('the published graph retains the namespace constant read and prunes function-local reads', async () => {
  const key = 'lang-resolution/typescript-namespace-const';
  const project = path.resolve(root, '../..', key);
  const expected = [];
  let localReads = 0;
  const { sites } = compilerReport(project, diagnostics[key], false, {
    onSourceFile(source, checker, compilerProject) {
      function visit(node) {
        if (node.kind === SyntaxKind.ReturnStatement) {
          const use = node.expression;
          const name = use.kind === SyntaxKind.PropertyAccessExpression ? use.name : use;
          assert.equal(name.kind, SyntaxKind.Identifier);
          const variable = checker
            .getSymbolAtLocation(name)
            ?.valueDeclaration?.resolve(compilerProject);
          assert.equal(variable?.kind, SyntaxKind.VariableDeclaration);
          const owner = node.parent.parent;
          assert.equal(owner.kind, SyntaxKind.FunctionDeclaration);
          let ancestor = variable.parent;
          while (ancestor && !isFunctionLikeDeclaration(ancestor)) ancestor = ancestor.parent;
          if (ancestor) localReads++;
          else {
            const target = variable.getSourceFile();
            const { file, start, end } = sourceRange(project, use);
            expected.push([
              file,
              owner.name.text,
              'read',
              start,
              end,
              path.relative(project, target.fileName),
              variable.name.text,
              target.getLineAndCharacterOfPosition(variable.name.getStart()).line,
            ]);
          }
        }
        node.forEachChild(visit);
      }
      visit(source);
    },
  }).VARIABLE_READS;
  assert.equal(sites.length, 1);
  assert.equal(localReads, 1);
  assert.equal(expected.length, 2);
  const { graph } = await runPipelineFromRepo(project, () => {});
  const actual = [...graph.iterRelationshipsByType('ACCESSES')].map((edge) => {
    const reader = graph.getNode(edge.sourceId);
    const variable = graph.getNode(edge.targetId);
    assert.equal(variable.label, 'Const');
    const { kind, start, end } = publishedPropertyAccess(edge);
    return [
      reader.properties.filePath,
      reader.properties.name,
      kind,
      start,
      end,
      variable.properties.filePath,
      variable.properties.name,
      variable.properties.startLine,
    ];
  });
  assert.deepEqual(actual.sort(compareStringTuples), expected.sort(compareStringTuples));
});
test(
  'NodeNext package format determines whether an import-bearing file has a CommonJS default',
  checkNodeModuleFormat,
);

test('an oversized inherited type leaves other signatures resolvable', () => {
  const substitutions = new HeritageSubstitutions();
  substitutions.registerBase(
    'Child',
    'Base',
    {
      typeParameters: [{ name: 'T' }, { name: 'U' }],
    },
    ['X'.repeat(32769), 'string'],
  );
  const specialize = substitutions.forClass('Child', new Map([['Child', ['Base']]]));
  assert.equal(specialize('Base', 'first', ['Array<T>']), null);
  assert.deepEqual(specialize('Base', 'second', ['Array<U>']), ['Array<string>']);
});

test('TypeScript module-kind evidence survives serialization and is consumed once', () => {
  const parser = new Parser();
  parser.setLanguage(TypeScript.typescript);
  const assignment = 'module.exports.value = 1;';
  for (const [suffix, prefix, commonJs] of [
    ['ts', '', true],
    ['ts', 'export {}; ', false],
    ['ts', 'import "./dep"; ', false],
    ['cts', 'export {}; ', true],
    ['mts', '', false],
  ]) {
    const file = 'module.' + suffix;
    const source = prefix + assignment;
    const parsed = extractParsedFile(
      typescriptProvider,
      source,
      file,
      undefined,
      parser.parse(source),
    );
    assert.ok(parsed);
    const captureSideChannel = typescriptProvider.collectCaptureSideChannel(file);
    if (prefix) {
      assert.equal(captureSideChannel, commonJs);
    } else {
      assert.equal(captureSideChannel.kind, 'typescript-declarations');
      assert.equal(captureSideChannel.scriptUnlessConfigured, true);
      assert.equal(captureSideChannel.commonJs, commonJs);
    }
    assert.deepEqual(
      JSON.parse(JSON.stringify({ ...parsed, captureSideChannel })).captureSideChannel,
      captureSideChannel,
    );
    assert.equal(typescriptProvider.collectCaptureSideChannel(file), undefined);
  }
});

test('property access IDs retain direction, endpoints and the complete source range', () => {
  const prefix = 'rel:ACCESSES:Function:a.ts:f->Property:b.ts:C.value:';
  const edge = {
    sourceId: 'Function:a.ts:f',
    targetId: 'Property:b.ts:C.value',
    reason: 'global',
    id: prefix + 'read:4:10:5:2',
  };
  assert.deepEqual(publishedPropertyAccess(edge), { kind: 'read', start: '4:10', end: '5:2' });
  assert.deepEqual(publishedPropertyAccess({ ...edge, id: prefix + 'write:4:10:5:2' }), {
    kind: 'write',
    start: '4:10',
    end: '5:2',
  });
  assert.equal(publishedPropertyAccess({ ...edge, reason: 'interface-dispatch' }), undefined);
  assert.equal(publishedPropertyAccess({ ...edge, reason: 'interface-dispatch-self' }), undefined);
  assert.throws(() => publishedPropertyAccess({ ...edge, reason: 'scope-resolution: write' }));
  assert.throws(() => publishedPropertyAccess({ ...edge, targetId: 'Property:b.ts:D.value' }));
  for (const suffix of ['read:4:10', 'call:4:10:5:2', 'read:4:10:4:10', 'read:4:10:4:2'])
    assert.throws(() => publishedPropertyAccess({ ...edge, id: prefix + suffix }));
});

test('published calls retain the compiler target at each stored call range', () => {
  const calls = [
    { file: 'a.ts', start: '1:0', end: '1:3', caller: 'main', target: 'first' },
    { file: 'a.ts', start: '2:0', end: '2:3', caller: 'main', target: 'first' },
    { file: 'a.ts', start: '3:0', end: '3:3', caller: 'main', target: 'second' },
  ];
  comparePublishedCalls(calls, calls);
  assert.throws(() => comparePublishedCalls(calls, calls.slice(1)), /Missing published CALLS/);
  assert.throws(
    () => comparePublishedCalls(calls, [...calls, calls[0]]),
    /Duplicate published CALLS/,
  );
  const swapped = [calls[0], { ...calls[1], target: 'second' }, { ...calls[2], target: 'first' }];
  assert.throws(() => comparePublishedCalls(calls, swapped), /Unexpected published CALLS/);
  comparePublishedCalls(calls, [{ caller: 'main', target: 'first' }, calls[2]]);
  assert.throws(
    () => comparePublishedCalls(calls, [calls[0], { caller: 'main', target: 'first' }, calls[2]]),
    /Mixed located and positionless CALLS/,
  );
  assert.throws(
    () => comparePublishedCalls(calls, [...calls, { caller: 'other', target: 'first' }]),
    /Unexpected published CALLS/,
  );
});

test('a free alias and a namespace member need disjoint publication evidence', () => {
  const pair = { caller: 'main', target: 'Tools.open' };
  const free = { ...pair, file: 'a.ts', start: '4:2', end: '4:8' };
  const member = { ...pair, file: 'a.ts', start: '4:11', end: '4:23' };
  const expected = [free, { ...member, member: true }];
  const check = (edges, receipts) => comparePublishedCalls(expected, edges, receipts);
  check([member, pair], [free]);
  assert.throws(() => check([member, pair]), /Mixed located and positionless/);
  assert.throws(() => check([member, pair], []), /Missing aggregated/);
  assert.throws(() => check([member, pair], [member]), /Unexpected aggregated/);
  assert.throws(() => check([free, pair], [member]), /Mixed located and positionless/);
  assert.throws(() => check([pair], [free, member]), /Missing published/);
  assert.throws(() => check([member, member, pair], [free]), /Duplicate published/);
  assert.throws(() => check([member, pair, pair], [free]), /Duplicate published/);
});

test('a local alias requires its own span and a receipt for the direct call', () => {
  const pair = { caller: 'view.tsx#1:0', target: 'ui.tsx#1:7' };
  const direct = { ...pair, file: 'view.tsx', start: '3:2', end: '3:10' };
  const local = { ...pair, file: 'view.tsx', start: '3:12', end: '3:20' };
  const alias = { file: 'view.tsx', start: '2:8', end: '2:12' };
  const expected = [direct, { ...local, alias }];
  const check = (edges, receipts) => comparePublishedCalls(expected, edges, receipts);
  check([local, pair], [direct]);
  assert.throws(() => check([local, pair]), /Mixed located and positionless/);
  assert.throws(() => check([direct, pair], [local]), /Mixed located and positionless/);
  assert.throws(() => check([local, pair], [local]), /Unexpected aggregated/);
  assert.throws(() => check([local, pair], []), /Missing aggregated/);
  assert.throws(() => check([pair], [direct, local]), /Missing published/);
  assert.throws(() => check([local, local, pair], [direct]), /Duplicate published/);
  assert.throws(() => check([local, pair], [direct, direct]), /Unexpected aggregated/);
  const decoy = { ...local, target: 'other.tsx#1:7' };
  assert.throws(() => check([decoy, pair], [direct]), /Unexpected published/);
});

test('wrapped namespace calls keep their own member spans beside the bare import', async (t) => {
  const project = mkdtempSync(path.join(tmpdir(), 'gitnexus-ts-member-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  writeFileSync(path.join(project, 'target.ts'), 'export function open() {}');
  writeFileSync(path.join(project, 'decoy.ts'), 'export function open() {}');
  writeFileSync(
    path.join(project, 'app.ts'),
    `import { open } from './target';
import * as Tools from './target';
import * as Other from './decoy';
export function use() {
  open();
  (Tools.open)();
  Tools['open']();
  Tools.open!();
  (Tools.open as typeof Tools.open)();
  (Tools.open satisfies typeof Tools.open)();
  (<typeof Tools.open>Tools.open)();
  ((Tools.open) /* lhs*/ as typeof /* rhs*/ Tools.open)();
  (Tools.open satisfies typeof Other.open)();
  (Tools.open satisfies () => void)();
}
`,
  );
  let calls;
  await compareProject(project, {}, [], ({ reference }) => {
    calls = reference.publishedCalls;
  });
  assert.deepEqual(new Set(calls.map(({ target }) => target)), new Set(['target.ts#1:7']));
  assert.deepEqual(
    calls.map(({ start, end, member }) => [start, end, Boolean(member)]),
    [
      ['5:2', '5:8', false],
      ['6:2', '6:16', true],
      ['7:2', '7:17', true],
      ['8:2', '8:15', true],
      ['9:2', '9:37', true],
      ['10:2', '10:44', true],
      ['11:2', '11:35', true],
      ['12:2', '12:57', true],
      ['13:2', '13:44', true],
      ['14:2', '14:37', true],
    ],
  );
});

test('keeps the key expression distinct from the invoked property', (t) => {
  const project = mkdtempSync(path.join(tmpdir(), 'gitnexus-ts-callable-property-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  writeFileSync(path.join(project, 'library.ts'), 'export function original() {}');
  writeFileSync(
    path.join(project, 'app.ts'),
    `import { original as named } from "./library";
export function use() {
  const saved = named;
  const obj = { "run": named, [42]: saved, named };
  obj["run"]();
  obj[42]();
  (obj.named)();
  obj.named();
  const Symbol = { iterator: Math.random() ? "run" as const : "named" as const };
  obj[Symbol.iterator]();
}`,
  );
  const { CALLABLE_PROPERTIES } = compilerReport(project);
  // The shadowed Symbol supplies two possible keys. Its own iterator property
  // belongs to the key expression and cannot identify either registration.
  assert.deepEqual(
    CALLABLE_PROPERTIES.sites.map(({ start, target }) => [start, target]),
    [
      ['5:2', 'app.ts#4:16'],
      ['6:2', 'app.ts#4:30'],
      ['7:2', 'app.ts#4:43'],
      ['8:2', 'app.ts#4:43'],
    ],
  );
});

test('checks grouped values independently of the property name', (t) => {
  const project = mkdtempSync(path.join(tmpdir(), 'gitnexus-grouped-values-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  writeFileSync(
    path.join(project, 'app.ts'),
    `function target() {}
function other() {}
export function save() {
  return {
    "go": (target),
    [42]: (((other))),
    [Symbol.iterator]: (target),
    dynamic: (Math.random() ? target : other),
  };
}`,
  );
  const { FUNCTION_VALUES } = compilerReport(project);
  assert.deepEqual(
    FUNCTION_VALUES.sites.map(({ start, end, target }) => [start, end, target]),
    [
      ['5:11', '5:17', 'app.ts#1:0'],
      ['6:13', '6:18', 'app.ts#2:0'],
      ['7:24', '7:30', 'app.ts#1:0'],
    ],
  );
});

test('a substituted call signature cannot identify the implementation of a cast member', async (t) => {
  const project = mkdtempSync(path.join(tmpdir(), 'gitnexus-ts-member-cast-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  writeFileSync(path.join(project, 'target.ts'), 'export function open() {}');
  writeFileSync(path.join(project, 'decoy.ts'), 'export function open() {}');
  writeFileSync(
    path.join(project, 'app.ts'),
    `import * as Tools from './target';
import * as Other from './decoy';
export function unsafe() {
  (Tools.open as typeof Other.open)();
  (Tools.open as unknown as typeof Tools.open)();
  (Tools.open as () => void)();
  (<typeof Other.open>Tools.open)();
  (Tools.open as typeof Other.open satisfies typeof Tools.open)();
}
`,
  );
  const { publishedCalls } = compilerReport(project);
  assert.deepEqual(
    publishedCalls.map(({ target }) => target),
    ['decoy.ts#1:7', 'target.ts#1:7', 'app.ts#6:17', 'decoy.ts#1:7', 'decoy.ts#1:7'],
  );
  const { graph } = await runPipelineFromRepo(project, () => {});
  assert.deepEqual([...graph.iterRelationshipsByType('CALLS')], []);
});

test('rejects erased tags and JSX components at exact call ranges in TypeScript and checkJs', async (t) => {
  const project = mkdtempSync(path.join(tmpdir(), 'gitnexus-erased-tags-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  writeFileSync(
    path.join(project, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        target: 'esnext',
        module: 'esnext',
        moduleResolution: 'bundler',
        jsx: 'preserve',
        allowJs: true,
        checkJs: true,
        noEmit: true,
        types: [],
      },
    }),
  );
  writeFileSync(
    path.join(project, 'lib.ts'),
    [
      'export function tag(parts: TemplateStringsArray, ...values: unknown[]) { return parts[0]; }',
      'export function View() { return null; }',
      'export class Box {',
      '  render(parts: TemplateStringsArray) { return parts[0]; }',
      '  static format(parts: TemplateStringsArray) { return parts[0]; }',
      '}',
      'export const plain = 0;',
      'export type { tag as erasedExport };',
    ].join('\n'),
  );
  writeFileSync(
    path.join(project, 'app.tsx'),
    [
      'import type { tag as erased } from "./lib.js";',
      'import { type tag as only, tag as live, type View as Hidden, View } from "./lib.js";',
      'import type * as NS from "./lib.js";',
      'import { plain, erasedExport } from "./lib.js";',
      'export function clause() { return erased`bad`; }',
      'export function specifier() { return (only)`bad`; }',
      'export function nested() { return live`${only`bad`}`; }',
      'export function hidden() { return <Hidden />; }',
      'export function visible() { return <View />; }',
      'export type Signature = typeof erased;',
      'export function element() { return (NS)["tag"]`bad`; }',
      'export function constructed() { return new NS.Box().render`bad`; }',
      'export function nonCallable() { return plain`bad`; }',
      'export function forwarded() { return erasedExport`bad`; }',
      'export function missing() { return View.missing`bad`; }',
      'export function stored() { const box = (new NS.Box()); return box.render`bad`; }',
      'export function nestedReceiver() { return (NS).Box.format`bad`; }',
    ].join('\n'),
  );
  writeFileSync(
    path.join(project, 'checked.js'),
    [
      '/** @import { tag as checked } from "./lib.js" */',
      'import { tag as real } from "./lib.js";',
      'export function hidden() { return checked`bad`; }',
      'export function visible() { return real`ok`; }',
    ].join('\n'),
  );
  const { counts } = await compareProject(project, {}, [
    'app.tsx:5:34 TS1361',
    'app.tsx:6:38 TS1361',
    'app.tsx:7:41 TS1361',
    'app.tsx:8:35 TS1361',
    'app.tsx:11:36 TS1361',
    'app.tsx:12:43 TS1361',
    'app.tsx:13:39 TS2349',
    'app.tsx:14:37 TS1362',
    'app.tsx:15:40 TS2339',
    'app.tsx:16:44 TS1361',
    'app.tsx:17:43 TS1361',
    'checked.js:3:34 TS1361',
  ]);
  // Both the construction and its tag are blocked. The outer tag in nested() stays live.
  assert.equal(counts.REJECTED_CALLS, 14);
  assert.equal(counts.CALLS, 3);
});

test('grouped constructors preserve their owners in TypeScript and checkJs', async (t) => {
  const project = mkdtempSync(path.join(tmpdir(), 'gitnexus-grouped-constructors-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  writeFileSync(
    path.join(project, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        target: 'esnext',
        module: 'esnext',
        moduleResolution: 'bundler',
        allowJs: true,
        checkJs: true,
        noEmit: true,
        types: [],
      },
    }),
  );
  writeFileSync(
    path.join(project, 'lib.ts'),
    `export class Box<T> {
  read() { return 1; }
  static info() { return 2; }
}
`,
  );
  const examples = `import { Box as Service } from "./lib.js";
import * as API from "./lib.js";
class Box { read() { return 0; } }
export function direct() { return new ((/* name */ Service)) /* args */ ().read(); }
export function qualified() { return new (API.Box)().read(); }
export function grouped() { return new (API).Box().read(); }
export function saved() { const box = new (Service)(); return box.read(); }
export function stored() { const box = (new (API.Box)()); return box.read(); }
export function metadata() { return (API).Box.info(); }
export function implicit() { return (new (Service)).read(); }
export function escaped() { return new (API.B\\u006fx)().read(); }
`;
  writeFileSync(path.join(project, 'checked.js'), examples);
  writeFileSync(
    path.join(project, 'app.ts'),
    examples +
      `import type { Box as Erased } from "./lib.js";
import type * as Missing from "./lib.js";
export function erased() { return new (Erased)().read(); }
export function hidden() { return new (Missing.Box)().read(); }
function factory(): any { return Service; }
export function dynamic() { return new (factory())(); }
export function applied() { return new (API.Box<number>)().read(); }
`,
  );
  const { counts } = await compareProject(project, {}, [
    'app.ts:14:39 TS1361',
    'app.ts:15:39 TS1361',
  ]);
  // The grouped factory result has no constructor identity. Only factory() is called by name.
  assert.equal(counts.CALLS, 33);
  assert.equal(counts.REJECTED_CALLS, 4);
});

test('namespace tags and components publish spans while constructors aggregate', async (t) => {
  const project = mkdtempSync(path.join(tmpdir(), 'gitnexus-tsx-members-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  writeFileSync(
    path.join(project, 'target.ts'),
    `export function format(strings: TemplateStringsArray) { return strings[0]; }
export function Button() { return null; }
export class Widget { constructor() {} }
`,
  );
  writeFileSync(
    path.join(project, 'app.tsx'),
    `import { Button, format, Widget } from './target';
import * as UI from './target';
export function use() {
  format\`a\`;
  UI.format\`b\`;
  const a = <Button/>;
  const b = <UI.Button/>;
  const c = <UI.Button></UI.Button>;
  new Widget();
  new UI.Widget();
}
`,
  );
  let calls;
  await compareProject(project, {}, [], ({ reference }) => {
    calls = reference.publishedCalls;
  });
  assert.deepEqual(
    calls.map(({ start, end, member }) => [start, end, Boolean(member)]),
    [
      ['4:2', '4:11', false],
      ['5:2', '5:14', true],
      ['6:12', '6:21', false],
      ['7:12', '7:24', true],
      ['8:12', '8:23', true],
      ['9:2', '9:14', false],
      ['10:2', '10:17', false],
    ],
  );
});

test('aggregated free calls retain each compiler range, caller and declaration', async (t) => {
  const project = mkdtempSync(path.join(tmpdir(), 'gitnexus-ts-free-calls-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  writeFileSync(path.join(project, 'defs.ts'), 'export function target() {}');
  writeFileSync(
    path.join(project, 'calls.ts'),
    `import { target as run } from './defs.js';
function other() {}
export function left() { run(); run(); other(); }
export function right() { run(); }
`,
  );
  const emitted = [];
  let reports;
  await compareProject(project, { onFreeCallSite: (site) => emitted.push(site) }, [], (value) => {
    reports = value;
  });
  const { reference, publishedCalls, freeCallSites } = reports;
  assert.equal(reference.publishedCalls.length, 4);
  assert.equal(emitted.length, 4);
  assert.equal(publishedCalls.length, 3);
  assert.ok(publishedCalls.every((edge) => !edge.site));
  const [first, repeated, other, right] = reference.publishedCalls;
  const published = publishedCalls.map(({ from, to }) => ({ caller: from, target: to }));
  const verify = (sites) => comparePublishedCalls(reference.publishedCalls, published, sites);
  verify(freeCallSites);
  assert.throws(() => verify([first, other, right]), /Missing aggregated CALLS/);
  assert.equal(freeCallSites.length, 4);
  assert.throws(() => verify([first, first, other, right]), /Unexpected aggregated CALLS/);
  const wrongCaller = { ...repeated, caller: right.caller };
  const wrongTarget = { ...repeated, target: other.target };
  assert.throws(
    () => verify([first, wrongCaller, other, { ...right, caller: first.caller }]),
    /Unexpected aggregated CALLS/,
  );
  assert.throws(
    () => verify([first, wrongTarget, { ...other, target: first.target }, right]),
    /Unexpected aggregated CALLS/,
  );
});

test('an unchecked shadowed receiver cannot acquire the typed receiver’s published edge', () => {
  const key = 'compiler-conformance/typescript-shadowed-receiver';
  const project = path.resolve(root, '../..', key);
  const { publishedCalls, uncheckedMemberSites } = compilerReport(project, diagnostics[key]);
  const unchecked = uncheckedMemberSites.find(
    (site) => site.file === 'app.ts' && site.start === '6:2',
  );
  assert.ok(unchecked && !unchecked.constructedTarget);
  const typedCall = publishedCalls.find((site) => site.file === 'app.ts' && site.start === '13:2');
  assert.ok(typedCall);
  const wrong = { ...unchecked, caller: 'app.ts#5:7', target: typedCall.target };
  assert.throws(
    () => comparePublishedCalls(publishedCalls, [...publishedCalls, wrong]),
    /Unexpected published CALLS/,
  );
});

test('conformance orders diagnostic codes numerically and identifiers by UTF-16 code unit', () => {
  assert.deepEqual(
    emittedDiagnosticCodes('error TS10: x\nerror TS2: y\nerror TS10: z'),
    [2, 10, 10],
  );
  const rows = [['é'], ['a,b', 'x'], ['Z'], ['a', 'b,x'], ['e\u0301'], ['z']];
  assert.deepEqual(rows.toSorted(compareStringTuples), [
    ['Z'],
    ['a', 'b,x'],
    ['a,b', 'x'],
    ['e\u0301'],
    ['z'],
    ['é'],
  ]);
});

test('runtime module exports agree with the JavaScript emitted by TypeScript', checkModuleValues);

test('published calls preserve signed numeric keys with grouped operands', async () => {
  const fixture = new URL(
    '../../../test/fixtures/typescript-signed-property-keys/',
    import.meta.url,
  );
  // The checker widens these expressions to number. Node supplies their actual property keys.
  compilerReport(fileURLToPath(fixture));
  const { SignedKeys, callNegative, callPositive, callDynamic } = await import(
    new URL('keys.ts', fixture)
  );
  const runtimeKeys = [];
  const keys = new Proxy(new SignedKeys(), {
    get(target, key) {
      runtimeKeys.push(key);
      return Reflect.get(target, key);
    },
  });
  callNegative(keys);
  callPositive(keys);
  callDynamic(keys, 1);
  assert.deepEqual(runtimeKeys, ['-1', '2', '-1']);
  const { graph } = await runPipelineFromRepo(fileURLToPath(fixture), () => {});
  const calls = Array.from(graph.iterRelationshipsByType('CALLS'), ({ sourceId, targetId }) => [
    graph.getNode(sourceId).properties.name,
    graph.getNode(targetId).properties.name,
  ]).sort(compareStringTuples);
  assert.deepEqual(calls, [
    [callNegative.name, runtimeKeys[0]],
    [callPositive.name, runtimeKeys[1]],
  ]);
});

test('two stored ownership edges cannot collapse into one method owner', async () => {
  const { graph } = await runPipelineFromRepo(root, () => {});
  const [edge] = graph.iterRelationshipsByType('HAS_METHOD');
  assert.equal(publishedMethodOwners(graph).get(edge.targetId)?.id, edge.sourceId);
  graph.addRelationship({ ...edge, id: edge.id + '-duplicate' });
  assert.throws(() => publishedMethodOwners(graph), /Multiple HAS_METHOD/);
});

test('a failed compiler fixture still reports failures from later projects', async (t) => {
  const projects = [];
  for (const name of ['first', 'second']) {
    const project = mkdtempSync(path.join(tmpdir(), `gitnexus-ts-${name}-`));
    t.after(() => rmSync(project, { recursive: true, force: true }));
    writeFileSync(path.join(project, 'invalid.ts'), 'const value: string = 123;');
    projects.push(project);
  }
  await assert.rejects(compareProjects(projects, {}), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(
      error.errors.map((failure) => failure.message),
      projects.map((project) => path.basename(project)),
    );
    assert.ok(
      error.errors.every((failure) => failure.cause.message.includes('TypeScript diagnostics')),
    );
    return true;
  });
});

test('swapping a static method and a dotted instance method fails the published call comparison', async (t) => {
  const project = mkdtempSync(path.join(tmpdir(), 'gitnexus-ts-static-method-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  writeFileSync(
    path.join(project, 'keys.ts'),
    `export class C {
  static m() { return 1; }
  ['static.m']() { return 2; }
}
export function run(c: C) { C.m(); c['static.m'](); }
`,
  );
  const { CALLS, publishedCalls } = compilerReport(project);
  assert.equal(publishedCalls.length, 2);
  assert.notEqual(CALLS.sites[0].target, CALLS.sites[1].target);
  const [first, second] = publishedCalls;
  assert.throws(
    () =>
      comparePublishedCalls(publishedCalls, [
        { ...first, target: second.target },
        { ...second, target: first.target },
      ]),
    /Unexpected published CALLS/,
  );
  await compareProject(project);
});

test('a decorator is outside the method that owns a call', async () => {
  const project = path.resolve(root, '../typescript-decorators');
  const { publishedCalls } = compilerReport(project);
  const caller = JSON.stringify(['feature.ts#6:7', false, 'execute', 'feature.ts#9:2']);
  assert.deepEqual(
    publishedCalls.map((call) => call.caller),
    [caller, caller],
  );
  const onDecorator = JSON.stringify(['feature.ts#6:7', false, 'execute', 'feature.ts#8:2']);
  assert.throws(
    () =>
      comparePublishedCalls(
        publishedCalls,
        publishedCalls.map((call) => ({ ...call, caller: onDecorator })),
      ),
    /Unexpected published CALLS/,
  );
  await compareProject(project);
});

test('the compiler assigns getter and setter calls to the declaring accessor', async (t) => {
  const project = mkdtempSync(path.join(tmpdir(), 'gitnexus-ts-accessor-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  writeFileSync(
    path.join(project, 'items.ts'),
    `class Item { save() {} }
export class Store {
  get item() { return new Item(); }
  static get defaultItem() { return new Item(); }
  set replacement(value: Item) { value.save(); }
  static set defaultItem(value: Item) { value.save(); }
}
`,
  );
  const { publishedCalls } = compilerReport(project);
  assert.deepEqual(
    publishedCalls.map(({ start, caller }) => [start, caller]),
    [
      ['3:22', JSON.stringify(['items.ts#2:7', false, 'item', 'items.ts#3:2'])],
      ['4:36', JSON.stringify(['items.ts#2:7', true, 'defaultItem', 'items.ts#4:2'])],
      ['5:33', JSON.stringify(['items.ts#2:7', false, 'replacement', 'items.ts#5:2'])],
      ['6:40', JSON.stringify(['items.ts#2:7', true, 'defaultItem', 'items.ts#6:2'])],
    ],
  );
  const swapped = publishedCalls.map((call) => ({ ...call }));
  [swapped[1].caller, swapped[3].caller] = [swapped[3].caller, swapped[1].caller];
  assert.throws(() => comparePublishedCalls(publishedCalls, swapped), /Unexpected published CALLS/);
  await compareProject(project);
});

test('a getter and setter referencing one type need separate declaration positions', async (t) => {
  const project = mkdtempSync(path.join(tmpdir(), 'gitnexus-accessor-types-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  writeFileSync(
    path.join(project, 'app.ts'),
    `class Item {}
class Wrapper {
  get item(): Item { throw 0; }
  set item(value: Item) {}
}
`,
  );
  let original;
  await assert.rejects(
    compareProject(project, {}, [], ({ reference, observed }) => {
      const [get, set] = observed.USES.sites;
      assert.deepEqual([get, set], reference.USES.sites);
      original = [get, set].map(({ start, ownerDeclaration }) => [start, ownerDeclaration]);
      [get.ownerDeclaration, set.ownerDeclaration] = [set.ownerDeclaration, get.ownerDeclaration];
    }),
    (error) => error.cause?.message.includes('Missing from GitNexus: app.ts:3:14..3:18'),
  );
  assert.deepEqual(original, [
    ['3:14', 'app.ts#3:2'],
    ['4:18', 'app.ts#4:2'],
  ]);
});

test('property comparisons include alias fields and exclude same-name inline parameters', async () => {
  const project = path.resolve(root, '../../lang-resolution/typescript-alias-fields');
  let reports;
  await compareProject(project, {}, [], (data) => {
    reports = data;
  });
  for (const report of [reports.reference, reports.observed]) {
    const reads = report.PROPERTY_READS.sites;
    assert.equal(reads.length, 6);
    assert.deepEqual(
      reads
        .filter(({ file, start }) => file === 'contracts.ts' && start.startsWith('14:'))
        .map(({ start, end, target }) => [start, end, target])
        .sort(compareStringTuples),
      [
        ['14:32', '14:45', 'contracts.ts#5:2'],
        ['14:9', '14:29', 'contracts.ts#6:2'],
      ],
    );
  }
});

test('property reads keep each span with the caller that owns it', async () => {
  const project = path.resolve(root, '../typescript-property-access');
  let original;
  await assert.rejects(
    compareProject(project, {}, [], ({ reference, observed }) => {
      const reads = (report) =>
        report.PROPERTY_READS.sites
          .filter((site) => site.target === 'ts/owners.ts#8:2')
          .sort((a, b) => compareCodeUnits(a.start, b.start));
      const sites = reads(observed);
      assert.deepEqual(sites, reads(reference));
      original = sites.map(({ start, end, owner }) => [start, end, owner]);
      // Both functions read the same property. The two edge sets and the
      // site-target pairs survive this swap unchanged.
      const [first, second] = sites;
      [first.start, second.start] = [second.start, first.start];
      [first.end, second.end] = [second.end, first.end];
    }),
    (error) => error.cause?.message.includes('Missing from GitNexus: ts/nested.ts:4:12..4:25'),
  );
  assert.deepEqual(original, [
    ['4:12', '4:25', 'ts/nested.ts#3:7'],
    ['9:9', '9:22', 'ts/nested.ts#8:7'],
  ]);
});

test('a call mismatch preserves independent observations for the audit', async (t) => {
  const project = mkdtempSync(path.join(tmpdir(), 'gitnexus-ts-partial-report-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  writeFileSync(
    path.join(project, 'app.ts'),
    'export function wrap<T>(value: T): T { return value; }\nexport function read() { wrap(1); }\n',
  );
  let reports;
  await assert.rejects(
    compareProject(project, {}, [], (data) => {
      reports = data;
      const [edge] = data.publishedCalls;
      data.publishedCalls.push({ ...edge, to: 'wrong.ts#1:1' });
    }),
    /Unexpected published CALLS/,
  );
  assert.ok(reports.reference.TYPE_PARAMETER_USES.sites.length > 0);
  assert.deepEqual(
    reports.observed.TYPE_PARAMETER_USES.sites,
    reports.reference.TYPE_PARAMETER_USES.sites,
  );
});

test('a call in a returned function belongs to that function', () => {
  const project = path.resolve(root, '../typescript-local-binding-identities');
  const calls = compilerReport(project).CALLS;
  const edge = calls.edges.find(({ from }) => from === 'anon.ts#2:9');
  assert.deepEqual(edge, { from: 'anon.ts#2:9', to: 'anon.ts#3:17' });
  const edges = calls.edges.map((entry) =>
    entry === edge ? { ...entry, from: 'anon.ts#1:7' } : entry,
  );
  assert.throws(() => compareReports(calls, { ...calls, edges }), /Missing from actual/);
});

test('dropping an arrow from a class type parameter default changes its compiler facts', () => {
  const project = path.resolve(root, '../typescript-literal-type-parameters');
  const expected = compilerReport(project).CLASS_TYPE_PARAMETERS;
  assert.equal(expected.edges.length, 1);
  const [edge] = expected.edges;
  const parameters = JSON.parse(edge.to);
  const callback = parameters.find(([name]) => name === 'Callback');
  assert.deepEqual(callback, ['Callback', '(value: Pair) => void', '(value: Pair) => void']);
  callback[2] = '(value: Pair) =';
  assert.throws(
    () =>
      compareReports(expected, {
        ...expected,
        edges: [{ ...edge, to: JSON.stringify(parameters) }],
      }),
    /Missing from actual/,
  );
});

test('quoted, escaped and numeric methods use the same property key across declarations', async (t) => {
  const project = mkdtempSync(path.join(tmpdir(), 'gitnexus-ts-method-keys-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  writeFileSync(
    path.join(project, 'keys.ts'),
    String.raw`class Base { 'read-value'() {} 100() {} }
class Derived extends Base { ["read\u002dvalue"]() {} 1e2() {} }
function invoke(value: Derived) { value['read-value'](); value[100](); }
`,
  );
  const report = compilerReport(project, [], true);
  const targets = (relation) => report[relation].edges.map(({ to }) => JSON.parse(to)).sort();
  const base = [
    ['keys.ts#1:0', false, '100'],
    ['keys.ts#1:0', false, 'read-value'],
  ];
  const derived = [
    ['keys.ts#2:0', false, '100'],
    ['keys.ts#2:0', false, 'read-value'],
  ];
  assert.deepEqual(targets('METHOD_OVERRIDES'), base);
  assert.deepEqual(targets('CALLS'), derived);
  assert.deepEqual(targets('HAS_METHOD'), [...base, ...derived]);
  await compareProject(project);
});

test('same-line type declarations retain exact columns and distinct uses', async (t) => {
  const project = mkdtempSync(path.join(tmpdir(), 'gitnexus-ts-type-positions-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const declarations = ['interface Shape {}', 'type Shape = string', 'enum Shape { Key }'];
  const lines = declarations.map((declaration, i) =>
    ['left', 'right']
      .map((name) => `function ${name}${i}() { ${declaration}; let value: Shape; }`)
      .join(' '),
  );
  writeFileSync(path.join(project, 'app.ts'), lines.join('\n'));
  const expected = lines.flatMap((line, i) =>
    [line.indexOf(declarations[i]), line.lastIndexOf(declarations[i])].map(
      (column) => 'app.ts#' + (i + 1) + ':' + column,
    ),
  );
  const { USES, DECLARATIONS } = compilerReport(project, [], true);
  assert.deepEqual(
    USES.sites.map((site) => site.target),
    expected,
  );
  for (let i = 0; i < expected.length; i += 2) {
    const sites = USES.sites.with(i, { ...USES.sites[i], target: expected[i + 1] });
    assert.throws(() => compareReports(USES, { ...USES, sites }), /Missing from actual/);
  }
  const edges = DECLARATIONS.edges.filter((edge) => edge.to !== 'Interface:Shape@' + expected[1]);
  assert.throws(
    () => compareReports(DECLARATIONS, { ...DECLARATIONS, edges }),
    /Missing from actual/,
  );
  await compareProject(project);
});

test('repeated recovery preserves nested, optional and asserted constructor ranges', () => {
  const source = 'new new Maker()(); new (new Maker!())!()?.run(); new Factory()?.();';
  for (const grammar of [TypeScript.typescript, TypeScript.tsx]) {
    const parser = new Parser();
    parser.setLanguage(grammar);
    let tree = parser.parse(source);
    for (let pass = 0; pass < 2; pass++) {
      tree = typescriptProvider.recoverParseTree(tree, source);
      assert.equal(tree.rootNode.hasError, false);
      assert.deepEqual(
        tree.rootNode
          .descendantsOfType('new_expression')
          .map(({ startIndex, endIndex }) => source.slice(startIndex, endIndex)),
        [
          'new new Maker()()',
          'new Maker()',
          'new (new Maker!())!()',
          'new Maker!()',
          'new Factory()',
        ],
      );
    }
  }
});

test('merged constructors retain the producer class through grouping and assertions', async (t) => {
  const project = mkdtempSync(path.join(tmpdir(), 'gitnexus-constructor-result-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  writeFileSync(
    path.join(project, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ESNext',
        module: 'ESNext',
        moduleResolution: 'bundler',
        strict: true,
        types: [],
        lib: ['esnext'],
        noEmit: true,
      },
    }),
  );
  const library = path.join(project, 'library.ts');
  const consumer = path.join(project, 'consumer.ts');
  const producer = `export class Child { run() { return 1; } }
export interface Factory { /** Class object. */ new (/* empty */): Child; }
export class Factory { /** Factory. */ constructor(/* empty */) { return Child; } }
`;
  writeFileSync(library, producer);
  writeFileSync(
    consumer,
    `import {Factory as Maker} from './library.js';
class Child { run() { return 2; } }
export function nested() { return new new Maker()().run(); }
export function grouped() { return new (new Maker(/*empty*/))(/*empty*/).run(); }
export function separated() { const C = new Maker(); return new C().run(); }
export function asserted() { return new new Maker!()!().run(); }
export function optional() { return new (new Maker())()?.run(); }
export function both() { return new (new Maker!())!()?.run(); }
export function decoy(item: Child) { return item.run(); }
`,
  );
  await compareProject(project, {}, [], ({ reference }) => {
    const sites = reference.CALLS.sites;
    assert.equal(sites.length, 19);
    for (let line = 3; line <= 8; line++)
      assert.deepEqual(
        sites
          .filter(({ start }) => start.startsWith(line + ':'))
          .map(({ target }) => target)
          .sort(compareCodeUnits),
        ['library.ts#1:21', 'library.ts#1:7', 'library.ts#3:7'],
      );
  });
  // A compatible signature can describe a different class from the returned value.
  const members = Array.from({ length: 34 }, (_, i) => 'static m' + i + '() {}').join('\n');
  writeFileSync(
    consumer,
    `import {Factory as Maker} from './library.js';
export class Child { run() { return 2; } }
export class Decoy { run() { return 3; } }
export interface Different { new (): Child; }
export class Different { constructor() { return Decoy; } }
export interface Dynamic { new (): Child; }
export class Dynamic { constructor(Child = Decoy) { return Child; } }
export interface F { new (): Child; }
export class F { constructor() { if (Math.random()) return Decoy; return Child; } }
export class Trap {
  'new F()'() { return Child; }
  '(new F())'() { return Decoy; }
  nested() { return new new F()().run(); }
  grouped() { return new (new F())().run(); }
  control() { return this['new F()'](); }
}
export class Wide { run() { return 5; } ${members} constructor() { return new Decoy(); } }
export interface Large { new (): Wide; }
export class Large { constructor() { return Wide; } }
export function truncated() { return new (new Large())().run(); }
export function mismatch() { return new (new Different())().run(); }
export function shadow() { return new (new Dynamic())().run(); }
export function stale() { let C = new Maker(); C = Child; return new C().run(); }
export function deferred() { let C = new Maker(); const change = () => { C = Child }; change(); return new C().run(); }
export function parameter(source: typeof Maker) { return new (new source())().run(); }
`,
  );
  compilerReport(project);
  const { graph } = await runPipelineFromRepo(project, () => {});
  const calls = [...graph.iterRelationshipsByType('CALLS')];
  const targets = (source) =>
    calls.filter(({ sourceId }) => sourceId === source).map(({ targetId }) => targetId);
  for (const method of ['nested', 'grouped', 'control']) {
    assert.deepEqual(targets(`Method:consumer.ts:Trap.${method}#0`), [
      method === 'control' ? 'Method:consumer.ts:Trap.new F()#0' : 'Class:consumer.ts:F',
    ]);
  }
  for (const [source, factory, file] of [
    ['truncated', 'Large', 'consumer.ts'],
    ['mismatch', 'Different', 'consumer.ts'],
    ['shadow', 'Dynamic', 'consumer.ts'],
    ['stale', 'Factory', 'library.ts'],
    ['deferred', 'Factory', 'library.ts'],
    ['parameter', 'Factory', 'library.ts'],
  ]) {
    const actual = targets('Function:consumer.ts:' + source);
    assert.ok(actual.includes(`Class:${file}:${factory}`));
    assert.ok(!actual.some((id) => id.endsWith('.run#0') || /:(?:Child|Wide|Decoy)$/.test(id)));
  }

  // A direct eval in the producing module can replace even a class binding.
  writeFileSync(
    library,
    producer +
      `export class Decoy { run() { return 0; } }
export function change() { if (Math.random()) return; (eval)('Child = Decoy'); }
change();
`,
  );
  writeFileSync(
    consumer,
    `import {Factory as Maker} from './library.js';
export function guarded() { return new new Maker()().run(); }
`,
  );
  compilerReport(project);
  const modified = await runPipelineFromRepo(project, () => {});
  assert.deepEqual(
    [...modified.graph.iterRelationshipsByType('CALLS')]
      .filter(({ sourceId }) => sourceId === 'Function:consumer.ts:guarded')
      .map(({ targetId }) => targetId),
    ['Class:library.ts:Factory'],
  );
});

test('constructors with the same class name resolve in their own namespaces', () => {
  const calls = compilerReport(path.resolve(root, '../typescript-namespace-constructors')).CALLS;
  const [localA, localB, qualifiedA, qualifiedB] = calls.sites;
  assert.equal(calls.sites.length, 4);
  assert.notEqual(localA.target, localB.target);
  assert.equal(qualifiedA.target, localA.target);
  assert.equal(qualifiedB.target, localB.target);
  const sites = [localA, localB, qualifiedA, { ...qualifiedB, target: qualifiedA.target }];
  assert.throws(() => compareReports(calls, { ...calls, sites }), /Missing from/);
});

test('distinct qualified local classes keep their graph IDs when preceding lines move', async (t) => {
  const project = mkdtempSync(path.join(tmpdir(), 'gitnexus-ts-local-classes-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const source = ['A', 'B']
    .map(
      (owner) =>
        `export class ${owner} { build() { class Helper { run() {} } return new Helper(); } }`,
    )
    .join('\n');
  async function classIds(prefix) {
    writeFileSync(path.join(project, 'classes.ts'), prefix + source);
    const { pipeline } = await compareProject(project);
    return pipeline.graph.nodes
      .filter((node) => node.label === 'Class' && node.properties.name === 'Helper')
      .map((node) => node.id)
      .sort(compareCodeUnits);
  }
  const ids = await classIds('');
  assert.equal(new Set(ids).size, 2);
  assert.deepEqual(await classIds('\n\n'), ids);
});

test('the compiler distinguishes unique symbol keys in overrides and interface contracts', (t) => {
  const project = mkdtempSync(path.join(tmpdir(), 'gitnexus-ts-symbol-keys-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  writeFileSync(
    path.join(project, 'keys.ts'),
    `declare const first: unique symbol, second: unique symbol;
interface Contract { [Symbol.iterator](): void }
class Base { [Symbol.iterator]() {} [first]() {} }
class Derived extends Base implements Contract { [Symbol.iterator]() {} [second]() {} }
`,
  );
  const facts = compilerReport(project);
  assert.deepEqual(facts.METHOD_OVERRIDES.edges, [
    { from: 'keys.ts#4:0', to: JSON.stringify(['keys.ts#3:0', false, '[Symbol.iterator]']) },
  ]);
  assert.deepEqual(facts.METHOD_IMPLEMENTS.edges, [
    { from: JSON.stringify(['keys.ts#4:0', false, '[Symbol.iterator]']), to: 'keys.ts#2:21' },
  ]);
});

test('a diamond keeps both implementation contracts and the method selected on its derived interface', () => {
  const report = compilerReport(path.resolve(root, '../typescript-interface-contracts'));
  const inherited = 'index.ts#2:2';
  const specialized = 'index.ts#5:2';
  const contracts = report.METHOD_IMPLEMENTS;
  assert.deepEqual(new Set(contracts.edges.map(({ to }) => to)), new Set([inherited, specialized]));
  const edges = contracts.edges.filter(({ to }) => to !== inherited);
  assert.throws(() => compareReports(contracts, { ...contracts, edges }), /Missing from actual/);
  const overrides = report.METHOD_OVERRIDES;
  const selected = overrides.edges.find(({ from }) => from === 'index.ts#8:7');
  assert.equal(selected?.to, specialized);
  const wrong = overrides.edges.map((edge) =>
    edge === selected ? { ...edge, to: inherited } : edge,
  );
  assert.throws(
    () => compareReports(overrides, { ...overrides, edges: wrong }),
    /Missing from actual/,
  );
});

test('workspace package links survive asynchronous readers and are cleaned up on rejection', async () => {
  const project = path.resolve(root, '../typescript-named-over-star');
  let scratch;
  await assert.rejects(
    withWorkspacePackages(project, async (directory) => {
      scratch = directory;
      await Promise.resolve();
      const manifest = JSON.parse(
        readFileSync(path.join(directory, 'node_modules/@x/ui/package.json'), 'utf8'),
      );
      assert.equal(manifest.name, '@x/ui');
      throw new Error('reader rejected');
    }),
    /reader rejected/,
  );
  assert.notEqual(scratch, project);
  assert.equal(existsSync(scratch), false);
});

test('legacy baseUrl resolves the same imports as the compiler’s paths migration', async (t) => {
  const key = 'lang-resolution/typescript-pnpm-workspace-imports';
  const project = path.resolve(root, '../..', key);
  const diagnostics = JSON.parse(readFileSync(new URL('./diagnostics.json', import.meta.url)));
  const reference = compilerReport(project, diagnostics[key]).IMPORTS;
  assert.ok(
    reference.edges.some(
      ({ from, to }) => from === 'apps/web/src/baseurl.ts' && to === 'apps/web/src/utils/format.ts',
    ),
    'The compiler must exercise the baseUrl import',
  );
  const legacy = mkdtempSync(path.join(tmpdir(), 'gitnexus-ts-legacy-baseurl-'));
  t.after(() => rmSync(legacy, { recursive: true, force: true }));
  cpSync(project, legacy, { recursive: true });
  writeFileSync(
    path.join(legacy, 'apps/web/tsconfig.json'),
    JSON.stringify({
      compilerOptions: { baseUrl: 'src', paths: { '@ui/*': ['components/*'] } },
    }),
  );
  const { graph } = await runPipelineFromRepo(legacy, () => {});
  const edges = Array.from(graph.iterRelationshipsByType('IMPORTS'), ({ sourceId, targetId }) => ({
    from: graph.getNode(sourceId).properties.filePath,
    to: graph.getNode(targetId).properties.filePath,
  }));
  compareReports(reference, { edges, sites: [] });
});

test('invoked parameters with the same name retain their own declarations and types', () => {
  const report = compilerReport(
    path.resolve(root, '../typescript-parameter-calls'),
  ).PARAMETER_CALLS;
  assert.equal(report.sites.length, 2);
  const [numbers, strings] = report.sites;
  const [numberDeclaration, numberType] = JSON.parse(numbers.target);
  const [stringDeclaration, stringType] = JSON.parse(strings.target);
  assert.notEqual(numberDeclaration, stringDeclaration);
  assert.notEqual(numberType, stringType);
  for (const wrong of [
    [stringDeclaration, numberType],
    [numberDeclaration, stringType],
  ]) {
    const sites = [{ ...numbers, target: JSON.stringify(wrong) }, strings];
    assert.throws(() => compareReports(report, { ...report, sites }), /Missing from actual/);
  }
});

test('the compiler identifies an anonymous default class in its heritage and overrides', () => {
  const project = path.resolve(root, '../typescript-anonymous-default-class');
  const report = compilerReport(project, [], true);
  assert.deepEqual(report.EXTENDS.edges, [{ from: 'base.ts#2:15', to: 'base.ts#1:7' }]);
  assert.deepEqual(report.METHOD_OVERRIDES.edges, [
    { from: 'base.ts#2:15', to: JSON.stringify(['base.ts#1:7', false, 'run']) },
  ]);
  assert.ok(report.DECLARATIONS.edges.some(({ to }) => to === 'Class:default@base.ts#2:15'));
});

test('a JSX member and the function it invokes have different declarations at the same site', () => {
  const fixture = 'lang-resolution/typescript-jsx-as-call';
  const diagnostics = JSON.parse(
    readFileSync(new URL('./diagnostics.json', import.meta.url), 'utf8'),
  );
  const project = fileURLToPath(new URL('../../../test/fixtures/' + fixture, import.meta.url));
  const report = compilerReport(project, diagnostics[fixture]);
  assert.equal(report.CALLABLE_PROPERTIES.sites.length, 1);
  const [property] = report.CALLABLE_PROPERTIES.sites;
  const invocation = report.CALLS.sites.find(
    (site) =>
      site.file === property.file && site.start === property.start && site.end === property.end,
  );
  assert.ok(invocation);
  assert.notEqual(property.target, invocation.target);
  assert.throws(
    () => compareReports({ sites: [property] }, { sites: [invocation] }),
    /Missing from actual/,
  );
});

test('an unchecked call and a typed call to the same method keep distinct source locations', () => {
  const project = path.resolve(root, '../../lang-resolution/ts-virtual-dispatch');
  const report = compilerReport(project, ['src/app.ts:22:9 TS2339']);
  assert.equal(report.uncheckedMemberSites.length, 1);
  const [{ file, start: uncheckedStart }] = report.uncheckedMemberSites;
  const calls = report.CALLS.sites.filter(
    (site) => site.file === file && site.target === 'src/app.ts#14:2',
  );
  assert.equal(calls.length, 1);
  assert.notEqual(calls[0].start, uncheckedStart);
  assert.throws(
    () => compareReports({ sites: calls }, { sites: [{ ...calls[0], start: uncheckedStart }] }),
    /Missing from actual/,
  );
});

function matchesCallSite(site, { file, start, end }) {
  return site?.file === file && site.start === start && site.end === end;
}

// These casts leave the checker without a selected signature. The compiler
// comparison excludes the constructed method, so verify the raw graph as well.
function assertConstructedSaveSites(expected, { reference, observed, publishedCalls }) {
  assert.deepEqual(
    reference.uncheckedMemberSites,
    expected.map(({ site, declaration }) => ({ ...site, constructedTarget: declaration })),
  );
  for (const edge of expected) {
    const atSite = (site) => matchesCallSite(site, edge.site);
    assert.deepEqual(
      publishedCalls.filter(({ site }) => atSite(site)),
      [edge],
    );
    assert.deepEqual(
      observed.CALLS.sites.filter(atSite),
      [{ ...edge.site, status: 'resolved', target: edge.declaration }],
      'Constructed receiver binding at ' + edge.site.start,
    );
  }
}

test('cast receivers publish one save call per site with the exact owner and caller', async () => {
  const save = (caller, line, owner) => ({
    from: 'src/app.ts#' + caller,
    to: JSON.stringify(['src/' + owner + '.ts#1:7', false, 'save']),
    site: { file: 'src/app.ts', start: line + ':2', end: line + ':13' },
    declaration: 'src/' + owner + '.ts#2:2',
  });
  const cases = {
    'typescript-cast-constructor-inference': [save('4:0', 6, 'user')],
    'typescript-double-cast-inference': [save('4:0', 6, 'user'), save('4:0', 9, 'repo')],
    'typescript-satisfies-paren-constructor-inference': [
      save('49:7', 51, 'user'),
      save('59:7', 61, 'user'),
    ],
  };
  for (const [name, expected] of Object.entries(cases)) {
    const key = 'lang-resolution/' + name;
    const project = path.resolve(root, '../..', key);
    let reports;
    await compareProject(project, {}, diagnostics[key] ?? [], (data) => {
      reports = data;
    });
    assert.ok(reports, name);
    assertConstructedSaveSites(expected, reports);
    const { sites } = reports.observed.CALLS;
    for (const { site } of expected) {
      const binding = sites.find((value) => matchesCallSite(value, site));
      const others = sites.filter((value) => value !== binding);
      for (const replacement of [
        [],
        [binding, binding],
        [{ ...binding, status: 'unresolved' }],
        [{ ...binding, target: 'decoy.ts#2:2' }],
      ]) {
        const observed = { CALLS: { sites: [...others, ...replacement] } };
        assert.throws(
          () => assertConstructedSaveSites(expected, { ...reports, observed }),
          /Constructed receiver binding/,
        );
      }
    }
  }
});

test('the checker distinguishes derived, super and unrelated methods with the same spelling', () => {
  assert.equal(facts.CALLS.sites.length, 3);
  assert.equal(new Set(facts.CALLS.sites.map((site) => site.target)).size, 3);
  const observed = structuredClone(facts.CALLS);
  [observed.sites[0].target, observed.sites[1].target] = [
    observed.sites[1].target,
    observed.sites[0].target,
  ];
  assert.throws(() => compareReports(facts.CALLS, observed), /Missing from actual/);
});

test('type references carry the compiled source declaration', () => {
  assert.equal(facts.USES.sites.length, 2);
  const observed = structuredClone(facts.USES);
  observed.sites[0].target = observed.sites[1].target;
  assert.throws(() => compareReports(facts.USES, observed), /Missing from actual/);
});

test('type references and invocations select different sides of a shared spelling', (t) => {
  const project = mkdtempSync(path.join(tmpdir(), 'gitnexus-type-value-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  writeFileSync(
    path.join(project, 'values.ts'),
    'class Service { run() {} }\nexport const Remote = Service;\nexport interface Typed {}\n',
  );
  writeFileSync(
    path.join(project, 'app.ts'),
    `import { Remote, type Typed } from './values.js';
class Inner { run() {} }
interface Other {}
class Other { run() {} }
const Local = Inner;
interface Local { run(): void; }
type Alias = Other;
const Alias = Inner;
type Remote = Other;
export function use(l: Local, a: Alias, r: Remote) {
  return [l.run(), a.run(), r.run(), new Local(), new Alias(), new Remote()];
}
const Typed = Inner;
export function get(value: Typed) { return Typed; }
export function identity<T>(T: T): T { return T; }
`,
  );
  const { USES, CALLS, VARIABLE_READS, TYPE_PARAMETER_USES } = compilerReport(project);
  assert.deepEqual(VARIABLE_READS.sites, [
    { file: 'app.ts', start: '14:43', end: '14:48', status: 'resolved', target: 'app.ts#13:6' },
  ]);
  assert.deepEqual(
    TYPE_PARAMETER_USES.sites.map(({ start, end, target }) => [start, end, target]),
    [
      ['15:31', '15:32', 'app.ts#15:16/T'],
      ['15:35', '15:36', 'app.ts#15:16/T'],
    ],
  );
  assert.deepEqual(
    USES.sites.map(({ start, end, owner, target }) => [start, end, owner, target]),
    [
      ['7:13', '7:18', 'app.ts#7:0', 'app.ts#4:0'],
      ['9:14', '9:19', 'app.ts#9:0', 'app.ts#4:0'],
      ['10:23', '10:28', 'app.ts#10:7', 'app.ts#6:0'],
      ['10:33', '10:38', 'app.ts#10:7', 'app.ts#7:0'],
      ['10:43', '10:49', 'app.ts#10:7', 'app.ts#9:0'],
      ['14:27', '14:32', 'app.ts#14:7', 'values.ts#3:7'],
    ],
  );
  assert.deepEqual(
    CALLS.sites.map(({ start, end, target }) => [start, end, target]),
    [
      ['11:10', '11:17', 'app.ts#6:18'],
      ['11:19', '11:26', 'app.ts#4:14'],
      ['11:28', '11:35', 'app.ts#4:14'],
      ['11:37', '11:48', 'app.ts#2:0'],
      ['11:50', '11:61', 'app.ts#2:0'],
      ['11:63', '11:75', 'values.ts#1:0'],
    ],
  );
});

test('type references retain the correct source owner when one declaration is shared', async () => {
  const project = path.resolve(root, '../typescript-composite-heritage');
  let original;
  await assert.rejects(
    compareProject(project, {}, [], ({ reference, observed }) => {
      const box = (report) =>
        report.USES.sites
          .filter((site) => site.target === 'keys.ts#12:7')
          .sort((a, b) => compareCodeUnits(a.start, b.start));
      const sites = box(observed);
      assert.deepEqual(sites, box(reference));
      original = sites.map(({ start, owner }) => [start, owner]);
      // Swapping the class and method keeps both owner-target edges intact.
      [sites[0].owner, sites[1].owner] = [sites[1].owner, sites[0].owner];
    }),
    (error) => error.cause?.message.includes('Missing from GitNexus: keys.ts:13:44..13:47'),
  );
  assert.deepEqual(original, [
    ['13:44', 'keys.ts#13:7'],
    ['14:27', JSON.stringify(['keys.ts#13:7', false, 'read'])],
  ]);
});

test('a method with the same name in a different parent is a different override', () => {
  assert.equal(facts.METHOD_IMPLEMENTS.edges.length, 1);
  assert.equal(facts.METHOD_OVERRIDES.edges.length, 1);
  const observed = structuredClone(facts.METHOD_OVERRIDES);
  observed.edges[0].to = facts.METHOD_IMPLEMENTS.edges[0].to;
  assert.throws(() => compareReports(facts.METHOD_OVERRIDES, observed), /Missing from actual/);
});

test('a local variable and an imported alias of the same name resolve to distinct declarations', () => {
  const fixture = fileURLToPath(
    new URL(
      '../../../test/fixtures/compiler-conformance/typescript-variable-reads/',
      import.meta.url,
    ),
  );
  const reads = compilerReport(fixture).VARIABLE_READS;
  assert.equal(reads.sites.length, 3);
  assert.equal(new Set(reads.sites.map((site) => site.target)).size, 3);
  const wrong = structuredClone(reads);
  wrong.sites[2].target = wrong.sites[0].target;
  assert.throws(() => compareReports(reads, wrong), /Missing from actual/);
});

test('overload signatures bind calls while only implementations call constructors', async () => {
  const project = path.resolve(root, '../typescript-overload-return-bindings');
  const { publishedCalls, CALLS } = compilerReport(project);
  const bodies = publishedCalls.filter((call) => call.file === 'factory.ts');
  const method = JSON.stringify(['factory.ts#10:7', false, 'make', 'factory.ts#13:2']);
  assert.deepEqual(
    bodies.map(({ caller }) => caller),
    ['factory.ts#6:7', 'factory.ts#6:7', method, method],
  );
  const useSites = CALLS.sites.filter(({ file }) => file === 'use.ts');
  for (const [start, end, target] of [
    ['4:21', '4:29', '4:7'],
    ['5:21', '5:33', '5:7'],
    ['9:27', '9:42', '11:2'],
    ['10:27', '10:46', '12:2'],
    ['20:19', '20:39', '11:2'],
    ['21:27', '21:52', '12:2'],
  ]) {
    const sites = useSites.filter((site) => site.start === start && site.end === end);
    assert.deepEqual(
      sites.map((site) => site.target),
      ['factory.ts#' + target],
    );
  }
  const onSignature = JSON.stringify(['factory.ts#10:7', false, 'make', 'factory.ts#11:2']);
  assert.throws(
    () =>
      comparePublishedCalls(
        bodies,
        bodies.map((call) => ({
          ...call,
          caller: call.caller === method ? onSignature : 'factory.ts#4:7',
        })),
      ),
    /Unexpected published CALLS/,
  );
  await compareProject(project);
});

test('a returned string selects the first applicable overload across files', () => {
  const fixture = fileURLToPath(
    new URL(
      '../../../test/fixtures/compiler-conformance/typescript-overload-results/',
      import.meta.url,
    ),
  );
  const calls = compilerReport(fixture).CALLS;
  const selected = calls.sites.find((site) => site.file === 'consumer.ts' && site.start === '21:2');
  assert.ok(selected);
  assert.equal(selected.target, 'consumer.ts#11:2');
  for (const target of ['consumer.ts#10:2', 'consumer.ts#12:2']) {
    const mutated = calls.sites.map((site) => (site === selected ? { ...site, target } : site));
    assert.throws(() => compareReports(calls, { ...calls, sites: mutated }), /Missing from actual/);
  }
});

test('property writes retain their declaration and complete assignment span', () => {
  const project = 'lang-resolution/ts-write-access';
  const fixture = fileURLToPath(new URL('../../../test/fixtures/' + project, import.meta.url));
  const diagnostics = JSON.parse(
    readFileSync(new URL('./diagnostics.json', import.meta.url), 'utf8'),
  );
  const { PROPERTY_WRITES: writes, PROPERTY_READS: reads } = compilerReport(
    fixture,
    diagnostics[project],
    false,
    { propertyAccess: true },
  );
  assert.equal(reads.sites.length, 0);
  assert.equal(writes.sites.length, 2);
  const [first, second] = writes.sites;
  assert.notEqual(first.target, second.target);
  for (const changed of [
    { ...first, target: second.target },
    { ...first, end: '5:11' },
  ]) {
    assert.throws(
      () => compareReports(writes, { ...writes, sites: [changed, second] }),
      /Missing from actual/,
    );
  }
});

test('same-line local classes retain distinct construction and method targets', () => {
  const calls = compilerReport(path.resolve(root, '../typescript-local-classes')).CALLS;
  const left = 'index.ts#2:25';
  const right = 'index.ts#2:97';
  for (const [leftTarget, rightTarget] of [
    [left, right],
    [JSON.stringify([left, false, 'act']), JSON.stringify([right, false, 'act'])],
  ]) {
    const leftEdge = calls.edges.find(({ to }) => to === leftTarget);
    const rightEdge = calls.edges.find(({ to }) => to === rightTarget);
    assert.ok(leftEdge && rightEdge);
    const swapped = calls.edges.map((edge) => {
      if (edge === leftEdge) return { ...edge, to: rightEdge.to };
      if (edge === rightEdge) return { ...edge, to: leftEdge.to };
      return edge;
    });
    assert.throws(() => compareReports(calls, { ...calls, edges: swapped }), /Missing from actual/);
  }
});

test('a class property read and a same-named block local resolve to separate declarations', () => {
  const project = path.resolve(root, '../typescript-block-shadowing');
  const { PROPERTY_READS: fields, VARIABLE_READS: locals } = compilerReport(project, [], false, {
    propertyAccess: true,
  });
  const field = fields.sites.find((site) => site.file === 'box.ts');
  const local = locals.sites.find((site) => site.file === 'box.ts');
  assert.ok(field && local);
  assert.notEqual(field.target, local.target);
  const wrong = fields.sites.map((site) =>
    site === field ? { ...site, target: local.target } : site,
  );
  assert.throws(() => compareReports(fields, { ...fields, sites: wrong }), /Missing from actual/);
});

test('a rebound this receiver produces one call diagnostic at the compiler-rejected site', async () => {
  const directory = path.resolve(root, '../../lang-resolution/ts-dynamic-this-no-seed');
  const diagnostics = JSON.parse(
    readFileSync(new URL('./diagnostics.json', import.meta.url), 'utf8'),
  );
  const expected = diagnostics['lang-resolution/ts-dynamic-this-no-seed'];
  const reference = compilerReport(directory, expected);
  assert.equal(reference.uncheckedMemberSites.length, 1);
  const { pipeline } = await compareProject(directory, {}, expected);
  const drops = pipeline.resolutionOutcomes.filter(
    (outcome) =>
      outcome.kind === 'suppressed' &&
      outcome.reason === 'receiver-owned-but-unbound' &&
      outcome.siteKind === 'call',
  );
  assert.deepEqual(
    drops.map(({ filePath, range }) => [
      filePath,
      range.startLine + ':' + range.startCol,
      range.endLine + ':' + range.endCol,
    ]),
    reference.uncheckedMemberSites.map(({ file, start, end }) => [file, start, end]),
  );
});

test('module ownership exposes conflict candidates and marks erased file dependencies', async () => {
  const directory = path.resolve(root, '../typescript-module-ownership');
  const { graph, resolutionOutcomes } = await runPipelineFromRepo(directory, () => {});
  const conflicts = (resolutionOutcomes ?? []).filter(
    (outcome) => outcome.kind === 'reexport-ambiguous' && outcome.name === 'publish',
  );
  const candidates = ['def:left.ts#2:7:Function:publish', 'def:right.ts#1:7:Function:publish'];
  for (const barrel of ['ambiguous.ts', 'reversed.ts']) {
    const conflict = conflicts.find((outcome) => outcome.filePath === barrel);
    assert.deepEqual(conflict && [...conflict.candidateIds].sort(compareCodeUnits), candidates);
  }
  const imports = [...graph.iterRelationshipsByType('IMPORTS')];
  for (const file of ['types.ts', 'type-star.ts', 'type-namespace.ts']) {
    const edge = imports.find(
      (edge) => edge.sourceId === 'File:' + file && edge.targetId === 'File:left.ts',
    );
    assert.match(edge?.reason ?? '', /\(type-only\)/);
  }
});

test('a write to a parameter with a non-union declared type keeps the declared target', async () => {
  // Each fixture assigns a Second to a Base parameter. Check the static
  // declaration and the graph for all three right-hand sides.
  const project = path.resolve(root, '../typescript-instanceof-boundaries');
  await compareProject(
    project,
    {},
    diagnostics['compiler-conformance/typescript-instanceof-boundaries'],
  );
  const lines = readFileSync(path.join(project, 'entry.ts'), 'utf8').split('\n');
  const line = (prefix) => {
    const index = lines.findIndex((text) => text.startsWith(prefix));
    assert.notEqual(index, -1, prefix);
    return index + 1;
  };
  const run = (owner) => {
    const declaration = line(`class ${owner} `);
    return JSON.stringify([`entry.ts#${declaration}:0`, false, 'run']);
  };
  const { edges } = compilerReport(project).CALLS;
  for (const name of ['declaredWrite', 'declaredCallWrite', 'declaredAliasWrite']) {
    const declaration = line(`export function ${name}(`);
    const from = `entry.ts#${declaration}:7`;
    const targets = edges.filter((edge) => edge.from === from).map(({ to }) => to);
    assert.ok(targets.includes(run('Base')), name + ' calls Base.run');
    assert.ok(!targets.includes(run('Second')), name + ' never calls Second.run');
  }
});

test('compiler evidence survives a graph collector rejecting an unpublished call', async (t) => {
  const project = mkdtempSync(path.join(tmpdir(), 'gitnexus-ts-retained-report-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  writeFileSync(
    path.join(project, 'app.ts'),
    'function open() {}\nexport function use() { open(); }\n',
  );
  let reference;
  let complete = false;
  const options = {
    onCompilerReport(report) {
      reference = report;
    },
    onFreeCallSite(site) {
      site.targetId = 'missing-target';
    },
  };
  await assert.rejects(
    compareProject(project, options, [], () => {
      complete = true;
    }),
    /Unpublished CALLS .*missing-target/,
  );
  assert.equal(complete, false);
  assert.deepEqual(reference?.publishedCalls, [
    {
      file: 'app.ts',
      start: '2:24',
      end: '2:30',
      status: 'resolved',
      caller: 'app.ts#2:7',
      target: 'app.ts#1:0',
    },
  ]);
});

test('a publication mismatch preserves independent binding and type failures', async (t) => {
  const project = mkdtempSync(path.join(tmpdir(), 'gitnexus-ts-report-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  writeFileSync(
    path.join(project, 'app.ts'),
    'class Service { run() {} }\nexport function invoke(s: Service) { s.run(); }\n',
  );
  await assert.rejects(
    compareProject(project, {}, [], ({ reference, observed }) => {
      assert.equal(reference.publishedCalls.length, 1);
      assert.equal(observed.CALLS.edges.length, 1);
      assert.equal(observed.USES.sites.length, 1);
      observed.CALLS.edges.length = 0;
      observed.USES.sites.length = 0;
    }),
    (error) => {
      assert.ok(error instanceof AggregateError, error.message);
      const failures = error.errors.map((failure) => failure.message);
      assert.equal(failures.length, 3);
      assert.match(failures[0], /Missing published CALLS/);
      assert.deepEqual(
        new Set(failures.slice(1)),
        new Set([path.basename(project) + ' CALLS', path.basename(project) + ' USES']),
      );
      return true;
    },
  );
});

test('receiver endpoints keep the implementation separate from the selected overload', async (t) => {
  const project = mkdtempSync(path.join(tmpdir(), 'gitnexus-receiver-endpoint-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  writeFileSync(
    path.join(project, 'app.ts'),
    `class Subject {
  read(x: string): string;
  read(x: number): number;
  read(x: string | number) { return x }
}
class Other { read(x:number){return x} static read(x:number){return x} }
export function run(v:Subject, other:Other) {
  return [v.read(5), other.read(3), Other.read(2)]
}`,
  );
  const compare = (change) =>
    compareProject(project, { workerPoolSize: 1 }, [], ({ reference, publishedCalls }) => {
      const byStart = new Map(publishedCalls.map((edge) => [edge.site.start, edge]));
      const edges = ['8:10', '8:21', '8:36'].map((start) => byStart.get(start));
      assert.deepEqual(
        edges.map((e) => e.declaration),
        ['app.ts#4:2', 'app.ts#6:14', 'app.ts#6:39'],
      );
      assert.equal(reference.CALLS.sites[0].target, 'app.ts#3:2');
      change?.(edges, reference);
    });
  await compare();
  await assert.rejects(
    compare(([call]) => {
      call.declaration = 'app.ts#3:2';
    }),
    /Published CALLS declaration/,
  );
  await assert.rejects(
    compare(([, instance, staticCall]) => {
      [instance.declaration, staticCall.declaration] = [
        staticCall.declaration,
        instance.declaration,
      ];
    }),
    /Published CALLS declaration/,
  );
  await assert.rejects(
    compare(([call]) => {
      delete call.declaration;
    }),
    /Published CALLS declaration/,
  );
  await assert.rejects(
    compare((_, reference) => {
      delete reference.methodDeclarations;
    }),
    /Published CALLS declaration/,
  );
});

test('overloads share published positions only within the same method arity', async (t) => {
  const project = mkdtempSync(path.join(tmpdir(), 'gitnexus-overload-position-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  writeFileSync(
    path.join(project, 'app.ts'),
    `class Key {
  constructor();
  constructor(n: number);
  constructor(n?: number) {}
  pick(): string;
  pick(n: number): number;
  pick(n?: number): string | number { return n ?? "x" }
  read(this: Key): string;
  read(this: Key, n: number): string;
  read(this: Key, ...args: number[]) { return "" }
}
class Child extends Key { constructor(){ super() } }
class Other extends Key { constructor(){ super(1) } }
export function use(x: Key){return [x.pick(), x.pick(1), x.read(), x.read(1)]}`,
  );
  const compare = (change) =>
    compareProject(project, { workerPoolSize: 1 }, [], ({ reference, publishedCalls }) => {
      const byStart = new Map(publishedCalls.map((edge) => [edge.site.start, edge]));
      assert.deepEqual(
        reference.CALLS.sites.map(({ start, target }) => [
          start,
          target,
          byStart.get(start)?.declaration,
        ]),
        [
          ['12:41', 'app.ts#2:2', 'app.ts#2:2'],
          ['13:41', 'app.ts#3:2', 'app.ts#4:2'],
          ['14:36', 'app.ts#5:2', 'app.ts#5:2'],
          ['14:46', 'app.ts#6:2', 'app.ts#7:2'],
          ['14:57', 'app.ts#8:2', 'app.ts#8:2'],
          ['14:67', 'app.ts#9:2', 'app.ts#9:2'],
        ],
      );
      change?.(byStart);
    });
  await compare();
  for (const [start, wrong] of [
    ['12:41', 'app.ts#4:2'],
    ['13:41', 'app.ts#3:2'],
    ['14:36', 'app.ts#7:2'],
    ['14:57', 'app.ts#10:2'],
  ]) {
    await assert.rejects(
      compare((edges) => {
        edges.get(start).declaration = wrong;
      }),
      /Published CALLS declaration/,
    );
  }
});

test('merged interface signatures keep their own receiver endpoints', async () => {
  const project = path.resolve(root, '../typescript-merged-interface-overloads');
  const compare = (swap) =>
    compareProject(project, { workerPoolSize: 1 }, [], ({ publishedCalls }) => {
      const first = publishedCalls.find((edge) => edge.site?.start === '6:49');
      const second = publishedCalls.find((edge) => edge.site?.start === '7:52');
      assert.equal(first.declaration, 'index.ts#5:17');
      assert.equal(second.declaration, 'index.ts#2:2');
      if (swap) first.declaration = second.declaration;
    });
  await compare(false);
  await assert.rejects(compare(true), /Published CALLS declaration/);
});

test('comparison preserves the raw call sites and declaration identities retained by the audit', async (t) => {
  const project = mkdtempSync(path.join(tmpdir(), 'gitnexus-ts-audit-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  writeFileSync(
    path.join(project, 'app.ts'),
    'class Service { run() {} }\nexport function invoke(s: Service) { s.run(); }\n',
  );
  let retained;
  await compareProject(project, {}, [], ({ observed }) => {
    retained = observed;
  });
  const site = { file: 'app.ts', start: '2:37', end: '2:44' };
  const declaration = 'app.ts#1:16';
  assert.deepEqual(retained.CALLS.sites, [{ ...site, status: 'resolved', target: declaration }]);
  assert.equal(retained.CALLS.edges.length, 1);
  assert.deepEqual(retained.CALLS.edges[0].site, site);
  assert.equal(retained.CALLS.edges[0].declaration, declaration);
});

test('heritage respects lexical and script visibility in TypeScript and checkJs', async (t) => {
  for (const ext of ['ts', 'js']) {
    const project = mkdtempSync(path.join(tmpdir(), 'gitnexus-heritage-'));
    t.after(() => rmSync(project, { recursive: true, force: true }));
    writeFileSync(
      path.join(project, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'Bundler',
          moduleDetection: 'legacy',
          types: [],
          strict: true,
          allowJs: true,
          checkJs: true,
          noEmit: true,
        },
      }),
    );
    writeFileSync(
      path.join(project, 'published.' + ext),
      `export class Base { run() { return 1; } }
export class Array {}
export class Other { hidden() {} }
`,
    );
    writeFileSync(
      path.join(project, 'consumer.' + ext),
      `import * as published from './published.js';
class Base { run() { return 2; } }
export class Qualified extends published.Base {
  use() { return super.run(); }
}
export class Local extends Base {
  use() { return super.run(); }
}
export class Native extends Array${ext === 'ts' ? '<number>' : ''} {}
export class GroupedNamespace extends (/* owner */ published).Base {
  use() { return super.run(); }
}
export class GroupedBase extends (published.Base) {
  use() { return super.run(); }
}
const saved = published;
export function local() {
  const published = { Base };
  class Saved extends saved.Base {
    use() { return super.run(); }
  }
  class Literal extends published.Base {
    use() { return super.run(); }
  }
  return [Saved, Literal];
}
`,
    );
    writeFileSync(
      path.join(project, 'named.' + ext),
      `import { Array as Imported } from './published.js';
export class Chosen extends Imported {}
`,
    );
    writeFileSync(
      path.join(project, 'global.' + ext),
      `class ScriptBase { run() { return 3; } }
`,
    );
    writeFileSync(
      path.join(project, 'script.' + ext),
      `class ScriptChild extends ScriptBase {
  use() { return super.run(); }
}
`,
    );
    writeFileSync(
      path.join(project, 'implement.' + ext),
      ext === 'js'
        ? '/** @implements {ScriptBase} */\nclass Implementation { run() { return 4; } }\n'
        : 'class Implementation implements ScriptBase { run() { return 4; } }\n',
    );
    await compareProject(project, {}, [], ({ reference }) => {
      const edges = reference.EXTENDS.edges;
      assert.equal(edges.length, 8);
      assert.deepEqual(
        new Set(edges.map(({ from, to }) => from + ' -> ' + to)),
        new Set([
          `consumer.${ext}#3:7 -> published.${ext}#1:7`,
          `consumer.${ext}#6:7 -> consumer.${ext}#2:0`,
          `consumer.${ext}#10:7 -> published.${ext}#1:7`,
          `consumer.${ext}#13:7 -> published.${ext}#1:7`,
          `consumer.${ext}#19:2 -> published.${ext}#1:7`,
          `consumer.${ext}#22:2 -> consumer.${ext}#2:0`,
          `named.${ext}#2:7 -> published.${ext}#2:7`,
          `script.${ext}#1:0 -> global.${ext}#1:0`,
        ]),
      );
      assert.equal(reference.CALLS.sites.length, 7);
      assert.deepEqual(reference.IMPLEMENTS.edges, [
        { from: ext === 'js' ? 'implement.js#2:0' : 'implement.ts#1:0', to: `global.${ext}#1:0` },
      ]);
      assert.equal(reference.METHOD_IMPLEMENTS.edges.length, 1);
    });
    // An assignment or escape can replace a constructor with a structurally
    // compatible class. The declared property type then identifies the old value.
    const updated = 'updated.' + ext;
    writeFileSync(
      path.join(project, updated),
      `import * as published from './published.js';
class Base { run() { return 2; } }
const stable = { Base };
const changed = { Base };
const escaped = { Base };
changed.Base = published.Base;
Reflect.set(escaped, 'Base', published.Base);
export class Stable extends stable.Base { use() { return super.run(); } }
export class Changed extends changed.Base { use() { return super.run(); } }
export class Escaped extends escaped.Base { use() { return super.run(); } }
`,
    );
    compilerReport(project);
    const { graph } = await runPipelineFromRepo(project, () => {});
    for (const [kind, target, source] of [
      ['EXTENDS', `Class:${updated}:Base`, `Class:${updated}:Stable`],
      ['CALLS', `Method:${updated}:Base.run#0`, `Method:${updated}:Stable.use#0`],
    ]) {
      const sources = [...graph.iterRelationshipsByType(kind)]
        .filter(({ targetId }) => targetId === target)
        .map(({ sourceId }) => sourceId);
      assert.deepEqual(sources, [source]);
    }
  }
});

test('selected callable signatures stay separate from every executable branch', async () => {
  const project = 'lang-resolution/typescript-callable-alternatives';
  const directory = path.join(root, '..', '..', project);
  let reports;
  const { counts } = await compareProject(
    directory,
    { workerPoolSize: 1 },
    diagnostics[project],
    (report) => {
      reports = report;
    },
  );
  const { reference, publishedCalls, freeCallSites, observed, callableOrigins, declaredEvidence } =
    reports;
  assert.equal(counts.CALLS, 9);
  assert.deepEqual(
    reference.CALLS.sites
      .filter((site) => site.target === 'index.ts#14:15')
      .map((site) => site.start),
    ['23:8', '28:8', '38:8', '43:8'],
  );
  assert.equal(reference.publishedCalls.length, 9);
  assert.equal(publishedCalls.length, 10);
  const verify = (graph, origins) =>
    executableCallReport(reference, graph, origins, declaredEvidence);
  const expected = verify(observed, callableOrigins);
  const calls = publishedCalls.map(({ site, from, to }) => ({ ...site, caller: from, target: to }));
  const check = (list) => comparePublishedCalls(expected.publishedCalls, list, freeCallSites);
  check(calls);
  const left = calls.find((call) => call.start === '33:8' && call.target === 'sweep/index.ts#4:7');
  const fallback = calls.find((call) => call.start === '23:8');
  assert.ok(left && fallback);
  const without = calls.filter((call) => call !== left);
  assert.throws(() => check(without), /Missing published CALLS/);
  for (const change of [
    { start: '33:9' },
    { end: '33:15' },
    { caller: 'index.ts#16:7' },
    { target: 'sweep/index.ts#1:7' },
  ]) {
    assert.throws(() => check([...without, { ...left, ...change }]), /Unexpected published CALLS/);
  }
  assert.throws(
    () => check([...calls, { ...fallback, target: 'index.ts#14:15' }]),
    /Unexpected published CALLS/,
  );
  assert.throws(
    () => check([...calls, { ...fallback, target: 'sweep/index.ts#2:7' }]),
    /Unexpected published CALLS/,
  );
  const origins = structuredClone(callableOrigins);
  assert.equal(origins.length, 11);
  origins[0].source.start = '22:32';
  assert.throws(() => verify(observed, origins), /callable origins/i);
  const wrongAlias = structuredClone(callableOrigins);
  wrongAlias[0].alias = wrongAlias.at(-1).alias;
  assert.throws(() => verify(observed, wrongAlias), /callable origins/i);
  assert.throws(() => verify(observed, callableOrigins.slice(1)), /callable origins/i);
  const spoof = structuredClone(observed);
  spoof.USES.sites.find((site) => site.start === '21:47').target = 'index.ts#21:7';
  assert.throws(() => verify(spoof, callableOrigins), /signature/i);
});

test('same-line callable choices require the selected signature and one binding per branch', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'gitnexus-callable-alias-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    path.join(dir, 'main.ts'),
    `export type Handler = (x:number) => number;
function one(x:number){ return x+1 }
function two(x:number){ return x+2 }
export function pair(o:{a?: Handler; b?: Handler}){ const f=o.a ?? one; const g=o.b ?? two; return f(1)+g(2) }`,
  );
  let reports;
  await compareProject(dir, { workerPoolSize: 1 }, [], (value) => {
    reports = value;
  });
  const { reference, observed, callableOrigins, declaredEvidence } = reports;
  const verify = (graph, facts = declaredEvidence) =>
    executableCallReport(reference, graph, callableOrigins, facts);
  assert.deepEqual(
    verify(observed).CALLS.sites.map(({ start, end, target }) => [start, end, target]),
    [
      ['4:99', '4:103', 'main.ts#2:0'],
      ['4:104', '4:108', 'main.ts#3:0'],
    ],
  );
  assert.deepEqual(
    reference.callableChoices.map(({ signature, uses }) => [signature, uses[0].start]),
    [
      ['main.ts#1:22', '4:28'],
      ['main.ts#1:22', '4:41'],
    ],
  );
  for (const relation of ['CALLS', 'USES']) {
    const duplicate = structuredClone(observed);
    duplicate[relation].sites.push(duplicate[relation].sites[0]);
    assert.throws(() => verify(duplicate), /callable/i);
  }
  assert.throws(() => verify(observed, null), /callable signature evidence/i);
  const [fn] = declaredEvidence.functions;
  assert.deepEqual(fn, {
    range: { file: 'main.ts', start: '1:22', end: '1:42' },
    parent: { file: 'main.ts', start: '1:7', end: '1:43' },
  });
  for (const functions of [
    [],
    [fn, fn],
    [{ ...fn, range: { ...fn.range, end: '1:43' } }],
    [{ ...fn, parent: { ...fn.parent, start: '1:0' } }],
  ]) {
    assert.throws(() => verify(observed, { ...declaredEvidence, functions }), /function type/i);
  }
});

test('callable alternatives preserve alias scopes, closure captures and direct call spans', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'gitnexus-callable-choices-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    path.join(dir, 'lib.ts'),
    `export type Handler = (n:number)=>number;
export function first(n:number){return n+1}
export function second(n:number){return n+2}
export function decoy(n:number){ return n+3 }`,
  );
  writeFileSync(
    path.join(dir, 'main.ts'),
    `import { first as one, second as two, type Handler } from './lib';
function first(n:number){return n+4}
export function fallback(o:{cb?: Handler}) { const f = o.cb ?? one; return f(1) }
export function both(flag:boolean){const f = flag ? one : two; return f(2) + f(3)}
export function shadow(flag:boolean) { function one(n:number){return n+4} const f = flag ? one : two; return f(1) }
export function mix(flag:boolean){ const f = flag ? one : two; return f(1) + one(1) }
export function closure(flag:boolean) { const f = flag ? one : two; function inner() { return f(3) } return inner() }
export function reversed(flag:boolean) { const f = flag ? two : one; return f(1)}`,
  );
  let reports;
  await compareProject(dir, { workerPoolSize: 1 }, [], (report) => {
    reports = report;
  });
  const { reference, publishedCalls, freeCallSites } = reports;
  const first = 'lib.ts#2:7';
  const second = 'lib.ts#3:7';
  assert.deepEqual(
    reference.callableChoices.map(({ site, alias, targets }) => [site.start, alias.start, targets]),
    [
      ['3:75', '3:51', [first]],
      ['4:70', '4:41', [first, second]],
      ['4:77', '4:41', [first, second]],
      ['5:109', '5:80', ['main.ts#5:39', second]],
      ['6:70', '6:41', [first, second]],
      ['7:94', '7:46', [first, second]],
      ['8:76', '8:47', [second, first]],
    ],
  );
  assert.equal(publishedCalls.length, 15);
  assert.equal(freeCallSites.length, 2);
});

test('wrapper projections require exact callback declarations, owners and member keys', async () => {
  const project = 'lang-resolution/typescript-hoc-wrapped';
  let reports;
  await compareProject(
    path.resolve(root, '../..', project),
    { workerPoolSize: 1 },
    diagnostics[project],
    (value) => {
      reports = value;
    },
  );
  const { reference, observed, callbackEvidence, publishedCalls, freeCallSites } = reports;
  const snapshot = structuredClone(reports);
  const { expected, actual } = callbackReports(reference, observed, callbackEvidence);
  assert.deepEqual(reports, snapshot);
  assert.equal(expected.publishedCalls.length, 63);
  assert.deepEqual(actual.CALLABLE_PROPERTIES, reference.CALLABLE_PROPERTIES);
  const duplicate = structuredClone(observed);
  duplicate.CALLS.sites.push(duplicate.CALLS.sites[0]);
  assert.throws(() => executableCallReport(reference, duplicate, []), /Duplicate callable binding/);
  const calls = publishedCalls.map(({ site, from, to }) => ({ ...site, caller: from, target: to }));
  const check = (values, free = freeCallSites) =>
    comparePublishedCalls(expected.publishedCalls, values, free);
  check(calls);
  const file = 'src/block-callables.ts';
  const grouped = calls.find((call) => call.file === file && call.start === '38:2');
  assert.equal(grouped.target, file + '#32:9');
  assert.throws(() => check(calls.filter((call) => call !== grouped)), /Missing published CALLS/);
  const sibling = freeCallSites.find((call) => call.file === file && call.start === '38:2');
  assert.equal(sibling.target, file + '#37:23');
  assert.throws(
    () =>
      check(
        calls,
        freeCallSites.filter((call) => call !== sibling),
      ),
    /Missing aggregated CALLS/,
  );
  const forwarded = freeCallSites.find((call) => call.file === file && call.start === '9:2');
  assert.equal(forwarded.target, file + '#8:26');
  assert.throws(
    () =>
      check(
        calls,
        freeCallSites.map((call) =>
          call === forwarded ? { ...call, target: file + '#11:35' } : call,
        ),
      ),
    /Unexpected aggregated CALLS/,
  );

  function reject(change, reason) {
    const { observed, callbackEvidence } = structuredClone(reports);
    change(observed, callbackEvidence);
    assert.throws(() => callbackReports(reference, observed, callbackEvidence), reason);
  }
  reject((_, evidence) => {
    evidence.definitions.find((d) => d.body.start === '37:37').name.start = '41:8';
  }, /Callback declaration/);
  reject((_, evidence) => {
    evidence.callers.find((c) => c.site.start === '37:43').body.start = '37:23';
  }, /Callback lexical/);
  reject((_, evidence) => {
    evidence.definitions.find((d) => d.kind === 'Property').name.end = '15:11';
  }, /Callback declaration/);
  reject((graph) => {
    graph.CALLS.edges.find((e) => e.to === 'src/forward-ref.tsx#15:14').to = 'src/nested.tsx#49:19';
  }, /Expected values to be strictly equal/);
  reject((graph) => {
    graph.CALLABLE_PROPERTIES.edges.push({
      from: 'src/forward-ref.tsx',
      to: 'src/forward-ref.tsx#15:2',
    });
  }, /Duplicate inline member/);
});

test('reassigned inputs, repeated siblings and local API names give no wrapper proof', (t) => {
  const project = mkdtempSync(path.join(tmpdir(), 'gitnexus-callback-oracle-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  writeFileSync(
    path.join(project, 'app.ts'),
    `export function good() { return 1 }
function decoy() { return 2 }
function changed(fn:()=>number) { fn = decoy; return fn }
function partial(a:()=>number,b:()=>number) { return () => { a(); a() } }
const copied = changed(() => good());
const grouped = partial(() => good(), () => decoy());
const data = {map(fn:()=>number){return fn()}};
const item = data.map(() => good());
class Promise { constructor(run:()=>number) { run() } }
const value = new Promise(() => good());
export function invoke() { copied(); grouped(); }`,
  );
  const report = compilerReport(project);
  assert.equal(report.callbacks, undefined);
  assert.deepEqual(
    report.publishedCalls.slice(-2).map(({ start, target }) => [start, target]),
    [
      ['11:27', 'app.ts#3:20'],
      ['11:37', 'app.ts#4:53'],
    ],
  );
});

for (const [kind, parameter, invocation, supplied, expected = 'app.ts#1:0'] of [
  ['direct', 'cb: () => number', 'cb()', 'return invoke(input)'],
  ['grouped argument', 'cb: () => number', 'cb()', 'return invoke(((input)))'],
  ['named arrow', 'cb: () => number', 'cb()', 'const cb=()=>1;return invoke(cb)', 'app.ts#5:31'],
  [
    'named expression',
    'cb: () => number',
    'cb()',
    'const cb=function(){return 1};return invoke(cb)',
    'app.ts#5:31',
  ],
  ['alias', 'cb: Task<number>', 'cb()', 'return invoke(input)'],
  ['parentheses', 'o: {fn:()=>number}', 'o.fn()', 'return invoke({fn:((input))})'],
  ['local object', 'o: {fn:()=>number}', 'o.fn()', 'const args = {fn:input}; return invoke(args)'],
]) {
  test('requires an executable callback for a proven input through ' + kind, async (t) => {
    const project = mkdtempSync(path.join(tmpdir(), 'gitnexus-supplied-callback-'));
    t.after(() => rmSync(project, { recursive: true, force: true }));
    writeFileSync(
      path.join(project, 'app.ts'),
      `function input(){return 1}
function unrelated(){return 2}
type Task<T> = () => T;
function invoke(${parameter}){return ${invocation}}
export function run(){${supplied}}
export function unknown(cb: () => number){return cb()}`,
    );
    let reports;
    const { executableCalls } = await compareProject(
      project,
      { workerPoolSize: 1 },
      [],
      (value) => {
        reports = value;
      },
    );
    const { reference, observed, declaredEvidence, publishedCalls, freeCallSites } = reports;
    const calls = publishedCalls.map(({ site, from, to }) => ({
      ...site,
      caller: from,
      target: to,
    }));
    const nested = calls.filter(({ caller }) => caller === 'app.ts#4:0');
    assert.deepEqual(
      nested.map(({ target }) => target),
      [expected],
    );
    assert.equal(calls.length, 2);
    assert.equal(executableCalls.publishedCalls.length, 2);
    assert.equal(
      reference.publishedCalls.some(({ target }) => target === expected),
      false,
    );
    const check = (values) =>
      comparePublishedCalls(executableCalls.publishedCalls, values, freeCallSites);
    const [body] = nested;
    const others = calls.filter((value) => value !== body);
    check(calls);
    assert.throws(() => check(others), /Missing/);
    assert.throws(() => check([...others, { ...body, target: 'app.ts#2:0' }]), /Unexpected/);
    assert.throws(() => check([...calls, body]), /Duplicate/);
    const wrong = structuredClone(observed);
    wrong.CALLS.sites.find((site) => site.start.startsWith('5:')).target = 'app.ts#2:0';
    assert.throws(
      () => executableCallReport(reference, wrong, [], declaredEvidence),
      /Callback consumer/,
    );
    const { call, property } = reference.callbackInputs[0];
    const entries = declaredEvidence.inputs.filter(
      (input) => input.call === call.start + '-' + call.end && input.property === property,
    );
    assert.equal(entries.length, 1);
    const [arg] = entries;
    const misplaced = { ...arg, source: '1:0-1:1' };
    for (const inputs of [[], [{ ...arg, index: 1 }], [misplaced], [arg, arg], [arg, misplaced]])
      assert.throws(
        () => executableCallReport(reference, observed, [], { ...declaredEvidence, inputs }),
        /Callback input/,
      );
    const unknown = reference.PARAMETER_CALLS.sites.find((s) => s.start.startsWith('6:'));
    assert.ok(unknown);
    assert.throws(
      () => check([...calls, { ...unknown, caller: 'app.ts#6:7', target: 'app.ts#1:0' }]),
      /Unexpected/,
    );
  });
}

test('one supplied callback can have two branch targets and a separate fallback', async () => {
  const project = 'compiler-conformance/typescript-callback-assignment';
  let reports;
  const { executableCalls } = await compareProject(
    path.resolve(root, '../..', project),
    { workerPoolSize: 1 },
    diagnostics[project],
    (value) => {
      reports = value;
    },
  );
  const { reference, declaredEvidence } = reports;
  assert.deepEqual(
    reference.callbackInputs.map(({ supplied, targets }) => [supplied, targets]),
    [
      [true, ['index.ts#2:0', 'index.ts#3:0']],
      [false, ['index.ts#1:0']],
    ],
  );
  assert.equal(declaredEvidence.inputs.filter((arg) => !arg.call).length, 3);
  assert.deepEqual(
    executableCalls.publishedCalls
      .filter((site) => site.start === '7:2' && site.caller === 'index.ts#5:0')
      .map((site) => site.target)
      .sort(),
    ['index.ts#1:0', 'index.ts#2:0', 'index.ts#3:0'],
  );
});

test('direct callback invocations require the selected formal, signature and caller', async (t) => {
  const project = mkdtempSync(path.join(tmpdir(), 'gitnexus-direct-callback-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  writeFileSync(
    path.join(project, 'app.ts'),
    `function first(){return 1}
function second(){return 2}
function invoke(other:()=>number,cb:()=>number){return cb()}
export function run(){return invoke(second,first)}`,
  );
  let reports;
  const { executableCalls } = await compareProject(project, { workerPoolSize: 1 }, [], (value) => {
    reports = value;
  });
  const { reference, observed, declaredEvidence } = reports;
  const selected = executableCalls.publishedCalls.find((site) => site.start === '3:55');
  assert.equal(selected.caller, 'app.ts#3:0');
  assert.equal(selected.target, 'app.ts#1:0');
  const rejects = (change, reason) => {
    const facts = structuredClone(declaredEvidence);
    change(facts);
    assert.throws(() => executableCallReport(reference, observed, [], facts), reason);
  };
  rejects((facts) => facts.calls.pop(), /parameter invocation/);
  rejects((facts) => facts.calls.push(facts.calls[0]), /parameter invocation/);
  rejects((facts) => {
    facts.calls[0].name = 'other';
  }, /Parameter name/);
  rejects((facts) => {
    facts.calls[0].caller.start = '2:0';
  }, /Callback caller/);
  rejects((facts) => {
    facts.parameters[1].name = 'other';
  }, /Formal name/);
  rejects((facts) => facts.functions.pop(), /selected function type/);
  rejects((facts) => {
    facts.functions[1].parent.start = '2:0';
  }, /Function type parent/);
  rejects((facts) => facts.owners.clear(), /Published annotation/);
  rejects(
    (facts) => facts.owners.set('app.ts#3:0', ['()=>number', '()=>string']),
    /Published annotation/,
  );
});

test('named callback invocations require the exact alias, formal, arguments and signature', async (t) => {
  const project = mkdtempSync(path.join(tmpdir(), 'gitnexus-callback-alias-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  writeFileSync(path.join(project, 'api.ts'), 'export type Run<T> = (arg: T) => T;');
  writeFileSync(
    path.join(project, 'app.ts'),
    `import type { Run as Apply } from './api';
export function use(cb: Apply<string>) { return cb('text'); }`,
  );
  let reports;
  const { counts, executableCalls } = await compareProject(
    project,
    { workerPoolSize: 1 },
    [],
    (value) => {
      reports = value;
    },
  );
  assert.equal(counts.CALLS, 1);
  assert.equal(counts.PARAMETER_CALLS, 1);
  assert.deepEqual(executableCalls, { sites: [], edges: [], publishedCalls: [] });
  const { reference, observed, declaredEvidence } = reports;
  const snapshot = structuredClone(reports);
  const verify = (facts, graph) => executableCallReport(reference, graph, [], facts);
  verify(declaredEvidence, observed);
  assert.deepEqual(reports, snapshot);
  assert.throws(
    () => comparePublishedCalls([], reference.publishedCalls, reports.freeCallSites),
    /unexpected/i,
  );
  const rejects = (change, reason) => {
    const { declaredEvidence: facts, observed: graph } = structuredClone(reports);
    change(facts, graph);
    assert.throws(() => verify(facts, graph), reason);
  };
  rejects((facts) => {
    facts.functions[0].range.end = '1:36';
  }, /selected function type/);
  rejects((facts) => {
    facts.functions[0].parent.start = '1:0';
  }, /Function type parent/);
  rejects((facts) => {
    facts.parameters[0].position.start = '2:21';
  }, /formal declaration/);
  rejects((facts) => {
    facts.owners.set('app.ts#2:7', ['Run']);
  }, /Published annotation/);
  rejects((_, graph) => {
    graph.USES.sites[0].target = 'app.ts#1:7';
  }, /Alias reference target/);
  rejects((_, graph) => {
    graph.PARAMETER_CALLS.sites[0].target = JSON.stringify(['app.ts#2:20', 'Apply<number>']);
  }, /Callback parameter target/);
});

test('declaration-only callbacks require the indexed signature and parameter at the invocation', async () => {
  const project = 'lang-resolution/typescript-hof-callbacks';
  let reports;
  await compareProject(
    path.resolve(root, '../..', project),
    { workerPoolSize: 1 },
    diagnostics[project],
    (value) => {
      reports = value;
    },
  );
  const { reference, observed, declaredEvidence, publishedCalls, freeCallSites } = reports;
  const snapshot = structuredClone(reports);
  const verified = executableCallReport(reference, observed, [], declaredEvidence);
  const { expected: projected } = callbackReports(verified, observed, reports.callbackEvidence);
  assert.deepEqual(reports, snapshot);
  assert.equal(reference.publishedCalls.length, 20);
  assert.equal(projected.publishedCalls.length, 16);
  const query = (call) => call.file === 'src/query-hook.ts' && call.start === '8:9';
  assert.equal(reference.publishedCalls.find(query).target, 'src/query-hook.ts#7:45');
  assert.equal(projected.publishedCalls.find(query).target, 'src/query-hook.ts#16:13');
  const calls = publishedCalls.map(({ site, from, to }) => ({ ...site, caller: from, target: to }));
  const check = (values) => comparePublishedCalls(projected.publishedCalls, values, freeCallSites);
  check(calls);
  assert.throws(() => check(calls.slice(1)), /missing/i);
  assert.throws(() => check(calls.filter((call) => !query(call))), /missing/i);
  for (const proof of reference.declaredCallbacks) {
    const extra = reference.publishedCalls.find(
      (call) =>
        call.file === proof.site.file &&
        call.start === proof.site.start &&
        call.end === proof.site.end,
    );
    assert.ok(extra);
    assert.throws(() => check([...calls, extra]), /unexpected/i);
  }

  function rejects(change, reason) {
    const { observed, declaredEvidence: facts } = structuredClone(reports);
    change(facts, observed);
    assert.throws(() => executableCallReport(reference, observed, [], facts), reason);
  }
  const owner = 'src/store.ts#20:23';
  const producer = (facts) =>
    facts.parameters.find((p) => p.scope.file === 'src/store.ts' && p.scope.start === '20:23');
  const invoke = (facts) => facts.calls.find((c) => c.name === 'set');
  rejects((facts) => {
    invoke(facts).caller.end = '44:4';
  }, /Callback caller/);
  rejects((_, result) => {
    result.CALLS.sites.push(result.CALLS.sites.find(query));
  }, /Duplicate callable binding/);
  rejects((_, result) => {
    result.CALLS.sites.find((s) => s.target === 'src/query-hook.ts#7:24').target = owner;
  }, /Callback consumer/);
  rejects((facts) => {
    producer(facts).scope.end = '20:79';
  }, /Callback producer/);
  rejects((facts) => {
    producer(facts).name = 'wrong';
  }, /Producer parameter/);
  rejects((facts) => {
    producer(facts).index = 1;
  }, /Formal index/);
  rejects((facts) => facts.owners.delete(owner), /Published annotation/);
  rejects((facts) => facts.owners.set(owner, ['unknown']), /Published annotation/);
  rejects((facts) => {
    invoke(facts).scope.start = '39:11';
  }, /Parameter scope/);
  rejects(
    (facts) => facts.calls.push({ ...invoke(facts), name: 'other' }),
    /one parameter invocation/,
  );
  rejects((facts) => {
    facts.calls.find((c) => c.name === 'opts').property = 'other';
  }, /Callback property/);
  rejects((facts) => {
    facts.calls.find((c) => c.name === 'initializer').returned.end = '16:5';
  }, /Returned invocation/);
  rejects((facts) => {
    facts.arguments.find(
      (arg) => arg.site.file === 'src/store.ts' && arg.site.start === '41:4',
    ).body.end = '44:5';
  }, /Callback argument range/);
  rejects((facts) => {
    facts.functions.find(
      (f) => f.range.file === 'src/store.ts' && f.range.start === '10:29',
    ).parent.end = '10:60';
  }, /Function type parent/);
  rejects((_, result) => {
    result.USES.sites.find((s) => s.owner === owner).target = 'src/store.ts#10:1';
  }, /Alias reference target/);
  rejects((_, result) => {
    result.CALLS.sites.find((s) => s.target === owner).target = 'src/store.ts#22:24';
  }, /Typed callee target/);
  rejects((_, result) => {
    result.PARAMETER_CALLS.sites[0].target = 'another';
  }, /Factory parameter target/);
});

test('only immediate closures prove that sibling inputs execute on invocation', async (t) => {
  const project = mkdtempSync(path.join(tmpdir(), 'gitnexus-deferred-callbacks-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  writeFileSync(
    path.join(project, 'app.ts'),
    `function pair(a:()=>number,b:()=>number){ return function*(){ a(); b() } }
function replace(a:()=>number,b:()=>number){ return (x=(a=b))=>{ a(); b() } }
function immediate(a:()=>number,b:()=>number){ return async ()=>{ a(); b() } }
const lazy=pair(()=>1,()=>2);
const changed=replace(()=>1,()=>2);
const eager=immediate(()=>1,()=>2);
export function run(){lazy(); changed(); eager()}`,
  );
  const report = compilerReport(project);
  assert.deepEqual(
    report.callbacks.map(({ site, result }) => [site.start, result.signature.start]),
    [['7:41', '3:54']],
  );
  await compareProject(project, { workerPoolSize: 1 });
});

test('a returned function and a saved result require their own spans beside a direct call', async (t) => {
  const project = mkdtempSync(path.join(tmpdir(), 'gitnexus-returned-calls-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  writeFileSync(
    path.join(project, 'app.ts'),
    `function run(){return 1}
function pick(){return run}
function begin(){return pick}
export function execute(){
  const saved=pick()
  return run()+saved()+pick()()+begin()()()
}
export function shadow(){function run(){return 2};return begin()()()+run()}
export function local(){function pick(){function run(){return 3};return run} return pick()()}`,
  );
  let reports;
  const { counts } = await compareProject(project, { workerPoolSize: 1 }, [], (value) => {
    reports = value;
  });
  assert.equal(counts.CALLS, 14);
  const target = 'app.ts#1:0',
    caller = 'app.ts#4:7';
  const expected = reports.reference.publishedCalls.filter(
    (call) => call.target === target && call.caller === caller,
  );
  assert.deepEqual(
    expected.map((call) => [call.start, call.end, call.alias?.start, call.calledResult?.end]),
    [
      ['6:9', '6:14', undefined, undefined],
      ['6:15', '6:22', '5:8', undefined],
      ['6:23', '6:31', undefined, '6:29'],
      ['6:32', '6:43', undefined, '6:41'],
    ],
  );
  const [direct, alias, first, second] = expected;
  const aggregate = { target, caller };
  const check = (edges, receipts = [direct]) => comparePublishedCalls(expected, edges, receipts);
  check([aggregate, alias, first, second]);
  assert.throws(() => check([aggregate, alias, first], [direct, second]), /Missing published/);
  assert.throws(() => check([aggregate, alias, first, second], []), /Missing aggregated/);
  assert.throws(() => check([aggregate, alias, first, second, first]), /Duplicate published/);
  assert.throws(
    () => check([aggregate, alias, first, { ...second, end: '6:41' }]),
    /Unexpected published/,
  );
  assert.throws(
    () => check([aggregate, alias, first, { ...second, caller: 'app.ts#8:7' }]),
    /Unexpected published/,
  );
  assert.throws(
    () => check([aggregate, alias, first, { ...second, target: 'app.ts#2:0' }]),
    /Unexpected published/,
  );
});

test('a saved wrapper and its input at one span require distinct publication evidence', () => {
  const pair = { caller: 'app.ts#10:7', target: 'app.ts#9:23' };
  const body = { ...pair, file: 'app.ts', start: '10:42', end: '10:49' };
  const wrapper = { ...body, target: 'app.ts#5:46' };
  const alias = { file: 'app.ts', start: '9:6', end: '9:11' };
  const check = (edges, receipts) =>
    comparePublishedCalls([{ ...wrapper, alias }, body], edges, receipts);
  check([wrapper, pair], [body]);
  assert.throws(() => check([wrapper, pair], []), /Missing aggregated/);
  assert.throws(() => check([wrapper, pair], [wrapper]), /Unexpected aggregated/);
  assert.throws(() => check([pair], [body]), /Missing published/);
  assert.throws(
    () => check([wrapper, pair, { ...pair, target: wrapper.target }], [body]),
    /Unexpected published/,
  );
  assert.throws(() => check([wrapper, pair, body], [body]), /Mixed located and positionless/);
});
