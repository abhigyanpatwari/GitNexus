import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { decode, encode } from '@jridgewell/sourcemap-codec';
import { load } from 'js-yaml';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { rewriteSharedImports } from '../../scripts/rewrite-shared-imports.js';

const root = path.resolve(__dirname, '../../..');
const script = path.join(root, '.github/scripts/changed-coverage.cjs');
const cli = 'gitnexus/src/lib/a file.ts';
const web = 'gitnexus-web/src/lib/a file.ts';
const cliReport = 'gitnexus/coverage/lcov.info';
const webReport = 'gitnexus-web/coverage/lcov.info';
let cwd: string;
const env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
);
const git = (...args: string[]) => execFileSync('git', args, { cwd, env, stdio: 'pipe' });
function write(file: string, data: string) {
  const dest = path.join(cwd, file);
  mkdirSync(path.dirname(dest), { recursive: true });
  writeFileSync(dest, data);
}
function commit(message: string) {
  git('add', '--all');
  git('commit', '-qm', message, '--allow-empty', '--no-gpg-sign');
}
const source = (count: number) =>
  Array.from({ length: count }, (_, i) => `export const x${i} = ${i};\n`).join('');
function lcov(file: string, lines: number[], branches: string[] = []) {
  return [
    'TN:',
    'SF:' + file.slice(file.indexOf('/') + 1),
    ...lines.map((hits, i) => `DA:${i + 1},${hits}`),
    `LF:${lines.length}`,
    ...branches.map((entry) => 'BRDA:' + entry),
    `BRF:${branches.length}`,
    'end_of_record',
    '',
  ].join('\n');
}
function check(
  cliSelected = true,
  webSelected = false,
  conformance = false,
  evidence: string[] = ['conformance.json'],
) {
  return spawnSync(process.execPath, [script, cliReport, webReport, 'vitest.json', ...evidence], {
    cwd,
    env: {
      ...env,
      CLI: String(cliSelected),
      WEB: String(webSelected),
      CONFORMANCE: String(conformance),
    },
    encoding: 'utf8',
  });
}

function coveragePoint(start: number, end = start + 1) {
  return { start: { line: 2, column: start }, end: { line: 2, column: end } };
}

function branchEvidence(kind: string, column: number, end?: number) {
  return { type: kind, loc: coveragePoint(0, end), locations: [coveragePoint(column, end)] };
}

function writeCoverageEvidence(
  vitest: { branchMap: object; b: object },
  conformance: { branchMap: object; b: object },
  lines: number[] = [],
  report = 'conformance.json',
) {
  write('vitest.json', JSON.stringify({ [path.join(realpathSync(cwd), cli)]: vitest }));
  write(
    report,
    JSON.stringify({
      [cli.slice('gitnexus/'.length)]: {
        ...conformance,
        statementMap: Object.fromEntries(lines.map((line) => [line, { start: { line } }])),
        s: Object.fromEntries(lines.map((line) => [line, 1])),
      },
    }),
  );
}
beforeEach(() => {
  cwd = mkdtempSync(path.join(tmpdir(), 'changed-coverage-'));
  git('init', '-q', '-b', 'base');
  git('config', 'user.name', 'CI');
  git('config', 'user.email', 'ci@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  commit('empty base');
});
afterEach(() => rmSync(cwd, { force: true, recursive: true }));

it('omits conformance coverage for compiled files whose imports were rewritten after source mapping', () => {
  write(cli, source(20));
  commit('change CLI sources');
  const compiled = 'gitnexus/dist/lib/a file.js';
  write(compiled, "const shared = await import('../_shared/index.js');\n");
  write(
    'gitnexus/raw/v8.json',
    JSON.stringify({
      result: [{ url: pathToFileURL(path.join(realpathSync(cwd), compiled)).href, functions: [] }],
    }),
  );
  const producer = path.join(
    root,
    'gitnexus/tools/compiler-conformance/report-source-coverage.mjs',
  );
  const result = spawnSync(process.execPath, [producer, 'raw', 'source-coverage.json'], {
    cwd: path.join(cwd, 'gitnexus'),
    // The producer runs the runner's system Git, not one found through PATH.
    env: { ...env, PATH: '' },
    encoding: 'utf8',
  });
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  expect(readFileSync(path.join(cwd, 'gitnexus/source-coverage.json'), 'utf8')).toBe('{}\n');
});

it('preserves declaration map coordinates after rewriting a shared import', () => {
  const declaration = "export type { Fixture } from 'gitnexus-shared';";
  write('fixture.ts', declaration);
  write('shared.d.ts', "declare module 'gitnexus-shared' { export interface Fixture {} }");
  write(
    'tsconfig.json',
    JSON.stringify({
      compilerOptions: {
        declaration: true,
        declarationMap: true,
        emitDeclarationOnly: true,
        outDir: 'dist',
        types: [],
      },
      files: ['fixture.ts', 'shared.d.ts'],
    }),
  );
  const tsc = path.join(root, 'gitnexus/node_modules/typescript/lib/tsc.js');
  execFileSync(process.execPath, [tsc, '-p', 'tsconfig.json'], { cwd });
  const file = path.join(cwd, 'dist/fixture.d.ts');
  const target = './_shared/index.js';
  rewriteSharedImports(file, target, true);
  const emitted = readFileSync(file, 'utf8').split('\n')[0];
  expect(emitted).toBe(declaration.replace('gitnexus-shared', target));
  const map = JSON.parse(readFileSync(file + '.map', 'utf8'));
  expect(decode(map.mappings)[0].at(-1)).toEqual([emitted.length, 0, 0, declaration.length]);
});

it('keeps direct shared modules and root imports distinct on a single mapped line', () => {
  const line =
    "import { SupportedLanguages } from 'gitnexus-shared'; const load = () => import('gitnexus-shared/scope-resolution/scope-tree.js');";
  const expected =
    "import { SupportedLanguages } from '../_shared/index.js'; const load = () => import('../_shared/scope-resolution/scope-tree.js');";
  const untouched = "import { mock } from 'gitnexus-shared/test-helpers';";
  const columns = (text: string) => [
    text.indexOf('const load'),
    text.indexOf('/scope-resolution'),
    text.length,
  ];
  const map = {
    version: 3,
    names: [],
    sources: ['a.ts'],
    mappings: encode([columns(line).map((column) => [column, 0, 0, column])]),
  };
  write('a.js', [line, untouched, '//# sourceMappingURL=a.js.map'].join('\n'));
  write('a.js.map', JSON.stringify(map));
  const file = path.join(cwd, 'a.js');
  expect(rewriteSharedImports(file, '../_shared/index.js', true)).toBe(true);
  expect(readFileSync(file, 'utf8').split('\n').slice(0, 2)).toEqual([expected, untouched]);
  const updated = JSON.parse(readFileSync(file + '.map', 'utf8'));
  expect(decode(updated.mappings)[0]).toEqual(
    columns(expected).map((column, i) => [column, 0, 0, columns(line)[i]]),
  );
  expect(rewriteSharedImports(file, '../_shared/index.js', true)).toBe(false);
});

it('maps the standalone and bundled worker branches following a rewritten import', async () => {
  const { buildSync, transformSync } = await import('esbuild');
  const body =
    "export const pick = async (side: number) => (await import('gitnexus-shared')).n + (side === 1 ? 10 : 11) + (side === 2 ? 20 : 21) + (side === 3 ? 30 : 31);";
  const sourceFile = 'src/lib/branches.ts';
  write('gitnexus/' + sourceFile, body);
  write('gitnexus/package.json', '{"type":"module"}');
  commit('add the TypeScript source');
  const project = path.join(realpathSync(cwd), 'gitnexus');
  const compiled = 'dist/lib/branches.js';
  // Match the conformance build. TypeScript and the worker bundle preserve
  // source starts but can disagree about the ends of the same ternaries.
  const tsc = fileURLToPath(new URL('bin/tsc', import.meta.resolve('typescript/package.json')));
  execFileSync(
    process.execPath,
    [
      tsc,
      '--noCheck',
      '--sourceMap',
      '--rootDir',
      'src',
      '--outDir',
      'dist',
      '--module',
      'esnext',
      sourceFile,
    ],
    { cwd: project, env },
  );
  const sharedSource = 'export const n: number = 1;';
  write('gitnexus-shared/src/index.ts', sharedSource);
  const shared = transformSync(sharedSource, {
    sourcefile: '../src/index.ts',
    loader: 'ts',
    format: 'esm',
    sourcemap: 'external',
  });
  write('gitnexus-shared/dist/index.js', shared.code + '//# sourceMappingURL=index.js.map\n');
  write('gitnexus-shared/dist/index.js.map', shared.map);
  cpSync(path.join(cwd, 'gitnexus-shared/dist'), path.join(project, 'dist/_shared'), {
    recursive: true,
  });
  const rewriteScript = pathToFileURL(
    path.join(root, 'gitnexus/scripts/rewrite-shared-imports.js'),
  );
  const invoke = (program: string, extraEnv = {}) =>
    execFileSync(process.execPath, ['--input-type=module', '--eval', program], {
      cwd: project,
      env: { ...env, ...extraEnv },
    });
  invoke(`import { relocateSharedSourceMap, rewriteSharedImports } from ${JSON.stringify(rewriteScript.href)};
    relocateSharedSourceMap('../gitnexus-shared/dist/index.js.map', 'dist/_shared/index.js.map');
    rewriteSharedImports(${JSON.stringify(path.join(project, compiled))}, '../_shared/index.js', true);`);
  write('gitnexus/dist/worker.mjs', "import { pick } from './lib/branches.js'; await pick(2);");
  const bundled = 'dist/core/ingestion/workers/parse-worker.bundled.js';
  buildSync({
    absWorkingDir: project,
    entryPoints: ['dist/worker.mjs'],
    outfile: bundled,
    format: 'esm',
    platform: 'node',
    bundle: true,
    sourcemap: 'linked',
  });
  const workerMap = JSON.parse(readFileSync(path.join(project, bundled + '.map'), 'utf8'));
  const sources = workerMap.sources.map((name: string) =>
    path.resolve(project, path.dirname(bundled), name),
  );
  expect(sources).toContain(path.resolve(project, '../gitnexus-shared/src/index.ts'));
  const runWorker = (entry: string, raw: string) =>
    invoke(
      `import { Worker } from 'node:worker_threads';
     import { pick } from './${compiled}';
     await pick(1);
     new Worker(new URL('./${entry}', import.meta.url), { execArgv: [] });`,
      { NODE_V8_COVERAGE: path.join(project, raw) },
    );
  const produce = (raw: string) =>
    spawnSync(
      process.execPath,
      [
        path.join(root, 'gitnexus/tools/compiler-conformance/report-source-coverage.mjs'),
        raw,
        'source.json',
        '--require-bundled-worker',
      ],
      { cwd: project, env, encoding: 'utf8' },
    );
  runWorker('dist/worker.mjs', 'unbundled');
  expect(produce('unbundled')).toMatchObject({
    status: 1,
    stderr: expect.stringContaining('No worker thread executed'),
  });
  runWorker(bundled, 'raw');
  expect(produce('raw')).toMatchObject({
    status: 0,
    stdout: expect.stringContaining('parse-worker.bundled.js'),
  });
  const result = JSON.parse(readFileSync(path.join(project, 'source.json'), 'utf8'))[sourceFile];
  const outcomes = new Map<number, boolean>();
  for (const [id, branch] of Object.entries(result.branchMap)) {
    const { locations } = branch as { locations: { start: { column: number } }[] };
    locations.forEach(({ start }, index) => {
      outcomes.set(start.column, outcomes.get(start.column) || result.b[id][index] > 0);
    });
  }
  expect(outcomes.get(body.indexOf('10'))).toBe(true);
  expect(outcomes.get(body.indexOf('20'))).toBe(true);
  expect(outcomes.get(body.indexOf('30'))).toBe(false);

  // Exercise the gate too. The standalone run takes the first true arm, the
  // worker takes the second, and neither takes the third.
  const point = (text: string) => ({ start: { line: 1, column: body.indexOf(text) } });
  const branchMap = [1, 2, 3].map((side) => ({
    type: 'cond-expr',
    loc: point(`side === ${side}`),
    locations: [point(`${side}0`), point(`${side}1`)],
  }));
  write(
    'vitest.json',
    JSON.stringify({
      [path.join(project, sourceFile)]: { branchMap, b: branchMap.map(() => [0, 0]) },
    }),
  );
  const misses = branchMap.flatMap((_, id) => [`1,${id},0,0`, `1,${id},1,0`]);
  write(cliReport, lcov('gitnexus/' + sourceFile, [1], misses));
  expect(check(true, false, true, ['gitnexus/source.json'])).toMatchObject({
    status: 0,
    stdout: expect.stringContaining('6/7 line and branch hits'),
  });

  const fallback = 'dist/core/ingestion/workers/parse-worker.js';
  write('gitnexus/' + fallback, "import '../../../worker.mjs';");
  runWorker(bundled, 'mixed');
  runWorker(fallback, 'mixed');
  expect(produce('mixed')).toMatchObject({
    status: 1,
    stderr: expect.stringContaining('Worker thread executed an unbundled parse worker'),
  });
  const modulePath = path.join(project, compiled);
  writeFileSync(modulePath, '// shifted generated offsets\n' + readFileSync(modulePath, 'utf8'));
  expect(produce('raw')).toMatchObject({
    status: 1,
    stderr: expect.stringContaining('Stale packaged import source map'),
  });
});

it('credits conformance coverage only for lines and uniquely matched Vitest branch outcomes', () => {
  write(cli, source(20));
  commit('change CLI sources');
  write(
    cliReport,
    lcov(
      cli,
      Array.from({ length: 20 }, (_, i) => Number(i < 15)),
      ['2,0,0,0', '2,1,0,0'],
    ),
  );
  writeCoverageEvidence(
    {
      branchMap: { 0: branchEvidence('if', 2), 1: branchEvidence('if', 6) },
      b: { 0: [0], 1: [0] },
    },
    {
      branchMap: {
        9: branchEvidence('if', 2, 20),
        8: branchEvidence('if', 4),
        7: branchEvidence('cond-expr', 6),
      },
      b: { 9: [1], 8: [1], 7: [1] },
    },
    [16, 17, 99],
  );
  expect(check(true, false, true)).toMatchObject({
    status: 0,
    stdout: expect.stringContaining('18/22 (81.81%)'),
  });
  expect(check()).toMatchObject({
    status: 1,
    stdout: expect.stringContaining('15/22 (68.18%)'),
  });
});

it('credits every conformance report once, even when each hits a different branch of a file', () => {
  write(cli, source(20));
  commit('change CLI sources');
  write(
    cliReport,
    lcov(
      cli,
      Array.from({ length: 20 }, (_, i) => Number(i < 15)),
      ['2,0,0,0', '2,1,0,0'],
    ),
  );
  const vitest = {
    branchMap: { 0: branchEvidence('if', 2), 1: branchEvidence('if', 6) },
    b: { 0: [0], 1: [0] },
  };
  const only = (id: number, column: number) => ({
    branchMap: { [id]: branchEvidence('if', column) },
    b: { [id]: [1] },
  });
  writeCoverageEvidence(vitest, only(5, 2), [], 'first.json');
  writeCoverageEvidence(vitest, only(6, 6), [], 'second.json');
  expect(check(true, false, true, ['first.json', 'second.json'])).toMatchObject({
    status: 1,
    stderr: '',
    stdout: expect.stringContaining('17/22 (77.27%)'),
  });
  expect(check(true, false, true, ['second.json', 'first.json']).stdout).toContain('17/22');
  expect(check(true, false, true, ['first.json']).stdout).toContain('16/22');
});

it('reads selected reports inside the checkout and runner temp and rejects other files', () => {
  commit('coverage run');
  const checkout = path.join(cwd, 'checkout');
  const runner = path.join(cwd, 'reports');
  const outside = path.join(cwd, 'reports-extra');
  write('checkout/lcov.info', lcov(cli, []));
  write('reports/lcov.info', lcov(web, []));
  write('checkout/vitest.json', '{}');
  write('reports/evidence.json', '{}');
  write('reports-extra/lcov.info', lcov(cli, []));
  write('reports-extra/evidence.json', '{}');
  const reports = [
    'lcov.info',
    path.join(runner, 'lcov.info'),
    'vitest.json',
    path.join(runner, 'evidence.json'),
  ];
  const run = (args: string[], temp = runner, selected = 'true') =>
    spawnSync(process.execPath, [script, ...args], {
      cwd: checkout,
      env: { ...env, CLI: selected, WEB: selected, CONFORMANCE: selected, RUNNER_TEMP: temp },
      encoding: 'utf8',
    });
  expect(run(reports)).toMatchObject({ status: 0, stderr: '' });
  for (const [index, file] of [
    'lcov.info',
    'lcov.info',
    'evidence.json',
    'evidence.json',
  ].entries()) {
    const args = [...reports];
    args[index] = path.join(outside, file);
    expect(run(args)).toMatchObject({ status: 1, stderr: expect.stringContaining('outside') });
    expect(run(args, runner, 'false')).toMatchObject({
      status: 1,
      stderr: expect.stringContaining('outside'),
    });
  }
  expect(run(reports, '')).toMatchObject({ status: 1, stderr: expect.stringContaining('outside') });
  expect(run(['a', 'b', 'c', 'd'], runner, 'false')).toMatchObject({ status: 0, stderr: '' });
  symlinkSync(outside, path.join(checkout, 'linked'), 'junction');
  expect(run(['linked/lcov.info', ...reports.slice(1)])).toMatchObject({
    status: 1,
    stderr: expect.stringContaining('outside'),
  });
});

it('fails closed without conformance evidence or with a missing report', () => {
  write(cli, source(20));
  commit('change CLI sources');
  write(cliReport, lcov(cli, Array<number>(20).fill(1)));
  const branchMap = { 0: branchEvidence('if', 2) };
  writeCoverageEvidence({ branchMap, b: { 0: [0] } }, { branchMap, b: { 0: [1] } });
  expect(check(true, false, true, [])).toMatchObject({
    status: 1,
    stderr: expect.stringContaining('evidence reports are required'),
  });
  expect(check(true, false, true, ['conformance.json', 'absent.json'])).toMatchObject({
    status: 1,
    stderr: expect.stringContaining('absent.json'),
  });
});

it.each(['vitest', 'conformance'] as const)('ignores ambiguous source positions in %s', (side) => {
  write(cli, source(20));
  commit('change CLI sources');
  const duplicate = branchEvidence('if', 2);
  write(
    cliReport,
    lcov(
      cli,
      Array.from({ length: 20 }, (_, i) => Number(i < 15)),
      side === 'vitest' ? ['2,0,0,0', '2,1,0,0'] : ['2,0,0,0'],
    ),
  );
  writeCoverageEvidence(
    side === 'vitest'
      ? { branchMap: { 0: duplicate, 1: duplicate }, b: { 0: [0], 1: [0] } }
      : { branchMap: { 0: duplicate }, b: { 0: [0] } },
    side === 'conformance'
      ? { branchMap: { 0: duplicate, 1: duplicate }, b: { 0: [1], 1: [1] } }
      : { branchMap: { 0: duplicate }, b: { 0: [1] } },
  );
  expect(check(true, false, true)).toMatchObject({
    status: 1,
    stdout: expect.stringContaining(side === 'vitest' ? '15/22' : '15/21'),
  });
});

it('requires the companion reports when conformance is selected', () => {
  write(cli, source(20));
  commit('change CLI sources');
  write(cliReport, lcov(cli, Array<number>(20).fill(1)));
  const result = check(true, false, true);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('vitest.json');
});

it('rejects inconsistent branch counters from the same Vitest run', () => {
  write(cli, source(20));
  commit('change CLI sources');
  write(cliReport, lcov(cli, Array<number>(20).fill(1), ['2,0,0,0']));
  const branchMap = { 0: branchEvidence('if', 2) };
  writeCoverageEvidence({ branchMap, b: { 0: [1] } }, { branchMap, b: { 0: [1] } });
  expect(check(true, false, true)).toMatchObject({
    status: 1,
    stderr: expect.stringContaining('Disagreeing Vitest coverage counters'),
  });
});

it('combines both package-relative paths, line hits and branch outcomes at exactly 80%', () => {
  write(cli, source(10));
  write(web, source(10));
  commit('change production sources');
  const cliHits = Array<number>(10).fill(1);
  write(cliReport, lcov(cli, cliHits, ['3,7,0,1', '3,7,1,0']));
  write(webReport, lcov(web, [1, 1, 1, 1, 1, 1, 1, 1, 0, 0], ['1,8,0,1', '1,8,1,-', '1,8,2,0']));
  expect(check(true, true)).toMatchObject({
    status: 0,
    stdout: expect.stringContaining('20/25 (80.00%)'),
  });
  // Only branch coverage changes, so a line-only gate would falsely pass.
  write(cliReport, lcov(cli, cliHits, ['3,7,0,-', '3,7,1,0']));
  expect(check(true, true)).toMatchObject({
    status: 1,
    stdout: expect.stringContaining('19/25 (76.00%)'),
  });
});

it('fails just below 80% and displays a percentage below the threshold', () => {
  write(cli, source(4004));
  commit('just below threshold');
  write(cliReport, lcov(cli, [...Array<number>(3203).fill(1), ...Array<number>(801).fill(0)]));
  expect(check()).toMatchObject({
    status: 1,
    stdout: expect.stringContaining('3203/4004 (79.99%)'),
  });
});

it('treats signed V8 execution counters as uncovered and rejects non-numeric counts', () => {
  write(cli, source(466));
  commit('CLI');
  // This negative BRDA count appeared in the hosted ignore-service.ts report.
  const report = lcov(cli, [1, -7364], ['466,22,1,-81']);
  write(cliReport, report);
  expect(check()).toMatchObject({ status: 1, stdout: expect.stringContaining('1/3 (33.33%)') });
  write(cliReport, report.replace('-81', 'invalid'));
  expect(check()).toMatchObject({ status: 1, stderr: expect.stringContaining('Invalid BRDA') });
});

it.each([
  [19, 0],
  [20, 1],
])('uses %i changed physical source lines for the small-change exemption', (count, status) => {
  write(cli, 'export const x = 0;\n' + '// a comment\n'.repeat(count - 1));
  write('docs/guide.md', source(40));
  commit('comments and code');
  write(cliReport, lcov(cli, [0]));
  expect(check().status).toBe(status);
});

it('excludes renamed unchanged lines, deletions, concurrent base changes and worktree edits', () => {
  const dest = 'gitnexus/src/lib/renamed.ts';
  write(cli, source(50));
  write('gitnexus/src/deleted.ts', source(22));
  commit('common ancestor');
  git('switch', '-qc', 'fork');
  git('mv', cli, dest);
  write(dest, source(50) + source(20));
  git('rm', '-q', 'gitnexus/src/deleted.ts');
  commit('fork changes');
  git('switch', '-q', 'base');
  write('gitnexus/src/base-only.ts', source(30));
  commit('base advanced');
  git('merge', '-q', '--no-ff', 'fork', '-m', 'tested merge tree');
  write('gitnexus/src/untracked.ts', source(20));
  write(dest, source(1));
  write(cliReport, lcov(dest, [...Array<number>(50).fill(0), ...Array<number>(20).fill(1)]));
  expect(check()).toMatchObject({ status: 0, stdout: expect.stringContaining('20/20 (100.00%)') });
});

it('skips docs, tests, declarations, fixtures, uninstrumented packages and Vitest exclusions', () => {
  for (const file of [
    'docs/guide.md',
    'gitnexus/test/unit/test.ts',
    'gitnexus/src/a.test.ts',
    'gitnexus/src/test/x.ts',
    'gitnexus/src/fixtures/x.ts',
    'gitnexus/src/a.d.ts',
    'gitnexus/src/cli/index.ts',
    'gitnexus/src/core/wiki/a.ts',
    'gitnexus-web/src/main.tsx',
    'gitnexus-web/src/workers/worker.ts',
    'gitnexus-web/src/core/lbug/a.ts',
    'gitnexus-web/src/core/tree-sitter/a.ts',
    'gitnexus-web/src/core/embeddings/a.ts',
    'gitnexus-shared/src/ex.ts',
  ])
    write(file, source(20));
  commit('non-coverable changes');
  expect(check(false)).toMatchObject({
    status: 0,
    stdout: expect.stringContaining('0 changed source lines'),
  });
});

it('accepts explicit LF:0 and BRF:0 for a changed type-only file', () => {
  write(cli, 'export interface Options {\n' + '  // empty\n'.repeat(20) + '}\n');
  commit('types');
  write(cliReport, lcov(cli, []));
  expect(check()).toMatchObject({
    status: 0,
    stdout: expect.stringContaining('22 changed source lines, 0 lines and branches'),
  });
});

it('rejects missing, truncated and incomplete reports even on a small change', () => {
  write(cli, source(1));
  commit('one line');
  expect(check()).toMatchObject({ status: 1, stderr: expect.stringContaining('lcov.info') });
  write(cliReport, lcov('gitnexus/src/unrelated.ts', [1]));
  expect(check()).toMatchObject({
    status: 1,
    stderr: expect.stringContaining('Missing LCOV record'),
  });
  write(cliReport, lcov(cli, [1]).replace('end_of_record', ''));
  expect(check()).toMatchObject({
    status: 1,
    stderr: expect.stringContaining('Incomplete LCOV report'),
  });
  write(cliReport, lcov(cli, [1]).replace('LF:1', 'LF:10'));
  expect(check()).toMatchObject({
    status: 1,
    stderr: expect.stringContaining('Incomplete LCOV totals'),
  });
  write(cliReport, lcov(cli, [1]) + lcov(cli, [0]));
  expect(check()).toMatchObject({
    status: 1,
    stderr: expect.stringContaining('Expected a single Vitest LCOV record'),
  });
});

it.skipIf(process.platform !== 'linux').each([
  [cli, cliReport, true, false],
  [web, webReport, false, true],
] as const)(
  'stages %s in the PR artifact before a failing gate, including a partial run',
  (file, reportPath, hasCli, hasWeb) => {
    const contract = load(
      readFileSync(path.join(root, '.github/workflows/ci-tests.yml'), 'utf8'),
    ) as {
      jobs: Record<
        string,
        {
          steps: {
            name?: string;
            id?: string;
            if?: string;
            run?: string;
            with?: { name?: string; path?: string };
            env?: Record<string, string>;
          }[];
          env?: Record<string, string>;
        }
      >;
    };
    const { steps, env: jobEnv } = contract.jobs['coverage-merge'];
    const providers = (jobEnv?.CONFORMANCE_PROVIDERS ?? '').split(' ');
    const snapshot = steps.findIndex(
      (s) => s.name === 'Preserve Vitest CLI LCOV for changed-code coverage',
    );
    const merge = steps.findIndex((s) => s.id === 'conformance-lcov');
    const stage = steps.findIndex((s) => s.id === 'stage-lcov');
    const upload = steps.findIndex((s) => s.with?.name === 'lcov');
    const gate = steps.findIndex((s) => s.run?.includes('.github/scripts/changed-coverage.cjs'));
    expect(stage).toBeGreaterThan(-1);
    expect(steps[stage].if).toContain("github.event_name == 'pull_request'");
    expect(upload).toBeGreaterThan(stage);
    expect(gate).toBeGreaterThan(upload);
    expect(steps[upload].with?.path).toBe('${{ runner.temp }}/lcov/');
    expect(steps[snapshot].if).toContain("github.event_name == 'pull_request'");
    expect(steps[snapshot].if).toContain('fromJSON(inputs.plan).run.conformance');
    expect(merge).toBeGreaterThan(snapshot);
    expect(stage).toBeGreaterThan(merge);
    expect(steps[gate].env?.CLI_REPORT).toBe(
      "${{ fromJSON(inputs.plan).run.conformance && 'vitest-lcov.info' || 'lcov.info' }}",
    );
    expect(steps[gate].env?.CONFORMANCE).toBe('${{ fromJSON(inputs.plan).run.conformance }}');
    const producer = contract.jobs['compiler-conformance'].steps.find((step) =>
      step.run?.includes('report-source-coverage.mjs'),
    );
    expect(producer?.if).toBe("github.event_name == 'pull_request'");
    expect(producer?.run).toContain('coverage/conformance/source-coverage.json');
    const temp = path.join(cwd, 'runner');
    write(file, source(20) + '// comment\n'.repeat(25));
    commit('uncovered change');
    const vitest = lcov(file, Array<number>(20).fill(0));
    write(reportPath, vitest);
    const scripts = '.github/scripts';
    mkdirSync(path.join(cwd, scripts), { recursive: true });
    for (const name of [
      'copy-ci-reports.sh',
      'changed-coverage.cjs',
      'git-executable.cjs',
      'conformance-coverage-evidence.cjs',
    ])
      copyFileSync(path.join(root, scripts, name), path.join(cwd, scripts, name));
    const shell = (step: number, dir = cwd, overrides = {}) => {
      const command = steps[step].run;
      if (!command) throw new Error(`Missing workflow command at step ${step}`);
      return spawnSync('bash', ['-ec', command], {
        cwd: dir,
        env: {
          ...env,
          CLI: 'true',
          WEB: 'true',
          RUNNER_TEMP: temp,
          CONFORMANCE_PROVIDERS: providers.join(' '),
          ...overrides,
        },
        encoding: 'utf8',
      });
    };
    if (hasCli) {
      expect(shell(snapshot).status).toBe(0);
      // c8 marks the comment lines as executed and reports differently
      // numbered branches. Retain this data for download, outside the gate.
      const conformance = lcov(file, Array<number>(45).fill(1), ['1,19,0,1']);
      for (const provider of providers)
        write(`runner/${provider}-conformance-coverage/lcov.info`, conformance);
      write('gitnexus/coverage/coverage-final.json', '{}');
      for (const provider of providers)
        write(`runner/${provider}-conformance-coverage/source-coverage.json`, '{}');
      expect(shell(merge, path.join(cwd, 'gitnexus')).status).toBe(0);
    }
    // Both packages are selected, but only one emitted a report. Simulate the
    // runner staging and uploading surviving files before the exit-code check.
    expect(shell(stage).status).toBe(0);
    const artifact = path.join(cwd, 'uploaded');
    cpSync(path.join(temp, 'lcov'), artifact, { recursive: true });
    const gateEnv = {
      CLI: String(hasCli),
      WEB: String(hasWeb),
      CLI_REPORT: hasCli ? 'vitest-lcov.info' : 'lcov.info',
      CONFORMANCE: String(hasCli),
    };
    expect(shell(gate, cwd, gateEnv)).toMatchObject({
      status: 1,
      stdout: expect.stringContaining('0/20 (0.00%)'),
    });
    expect(shell(gate, cwd, { ...gateEnv, CLI: 'true', WEB: 'true' })).toMatchObject({
      status: 1,
      stderr: expect.stringContaining('lcov.info'),
    });
    expect(readFileSync(path.join(artifact, reportPath), 'utf8')).toBe(
      readFileSync(path.join(cwd, reportPath), 'utf8'),
    );
    if (hasCli) {
      expect(readFileSync(path.join(artifact, 'gitnexus/coverage/vitest-lcov.info'), 'utf8')).toBe(
        vitest,
      );
      expect(readFileSync(path.join(artifact, reportPath), 'utf8')).toContain('DA:45,1');
    }
  },
);
