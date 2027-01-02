import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { parse } from '@babel/parser';
import { createParserForLanguage } from '../../../dist/core/tree-sitter/parser-loader.js';
import { checkProjects, checkReports } from '../native/projects.mjs';
import { observeProgram } from '../native/syntax.mjs';
import {
  checkJavaScriptPublications,
  javascriptGraphReport,
  javascriptReport,
  projects,
} from './compiler-report.mjs';

const project = projects.find((row) => row.project === 'javascript-dispatch');
const reference = javascriptReport(project);
const actual = await javascriptGraphReport(project.root, project.names, project.files);

test('leaves invalid keyword bindings and conflicting exports unrepaired', async () => {
  const file = 'invalid.js';
  const parser = await createParserForLanguage('javascript', file);
  for (const source of [
    "import { x as class } from './owner.js';",
    "import { if as eval } from './owner.js';",
    "import { if as local } from './owner.js'; const local = 1;",
    'export { missing as if };',
    "const local = 1; export { 'local' as if };",
    "export * as class from './a.js'; export * as 'class' from './b.js';",
  ]) {
    assert.throws(() => parse(source, { sourceType: 'module' }), SyntaxError);
    assert.equal(observeProgram(parser, source, file).reparsed, false, source);
  }
});

test('keeps inherited, overridden and repeated calls distinct on one line', () => {
  checkReports(project, reference, actual);
  checkJavaScriptPublications(reference, actual);
  const prints = reference.sites.filter((site) => site.name === 'print');
  assert.deepEqual(
    prints.map(({ start, end, target }) => [start, end, target]),
    [
      ['8:21', '8:34', 'documents.js#2:2'],
      ['8:36', '8:51', 'documents.js#10:2'],
      ['8:53', '8:66', 'documents.js#2:2'],
    ],
  );
  // Leave both published caller/callee pairs intact. Only the site changes.
  const wrong = structuredClone(reference);
  const [inherited, override] = wrong.sites.filter((site) => site.name === 'print');
  inherited.target = override.target;
  assert.throws(() => checkReports(project, wrong, actual), /preview\.js:8:21\.\.8:34/);
});

test('detects a missing or unexpected JavaScript call even when the edge set is unchanged', () => {
  const missing = structuredClone(actual);
  missing.sites.pop();
  assert.throws(() => checkReports(project, reference, missing), /GitNexus sites/);
  const extra = structuredClone(actual);
  extra.sites.push({ ...extra.sites[0], start: '9:2', end: '9:11' });
  assert.throws(() => checkReports(project, reference, extra), /GitNexus sites/);
});

test('checkJs selects encoded literal names for both declarations and element calls', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'gitnexus-js-literals-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const keys = ['[Symbol.iterator]', '#secret', '["quoted"]'];
  const methods = keys.map((key) => '[' + JSON.stringify(key) + '](){return 1;}');
  const calls = keys.map((key) => 'obj[' + JSON.stringify(key) + ']();');
  writeFileSync(
    path.join(root, 'app.js'),
    `class Store {${methods.join('\n')}}
export function read(){const obj=new Store(); ${calls.join('\n')}}`,
  );
  const names = new Set(keys.map((key) => '[' + JSON.stringify(key) + ']'));
  const files = ['app.js'];
  const fixture = {
    project: 'literal keys',
    root,
    names,
    files,
    sites: keys.length,
    edges: keys.length,
  };
  const expected = javascriptReport(fixture);
  const observed = await javascriptGraphReport(root, names, files);
  checkReports(fixture, expected, observed);
  checkJavaScriptPublications(expected, observed);
  assert.deepEqual(javascriptReport({ root, names: new Set(keys), files }).sites, []);
});

test('checkJs identifies the local declaration that owns an alias invocation', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'gitnexus-js-alias-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, 'target.js'), 'export function open() {}');
  writeFileSync(
    path.join(root, 'app.js'),
    `import { open } from './target.js';
import * as Tools from './target.js';
export function use() { open(); { const open = Tools.open; open(); } }
`,
  );
  const files = ['app.js', 'target.js'];
  const names = new Set(['open']);
  const expected = javascriptReport({ root, files, names });
  assert.deepEqual(expected.diagnostics, []);
  const [direct, copy] = expected.publishedCalls;
  assert.equal(direct.alias, undefined);
  assert.deepEqual(copy.alias, { file: 'app.js', start: '3:40', end: '3:44' });
  assert.equal(copy.target, 'target.js#1:7');
  const observed = await javascriptGraphReport(root, names, files);
  checkJavaScriptPublications(expected, observed);
  assert.deepEqual(observed.freeCallSites, [direct]);
  const located = observed.edges.find((call) => call.site);
  assert.deepEqual(located?.site, { file: 'app.js', start: '3:59', end: '3:65' });
  assert.throws(
    () => checkJavaScriptPublications(expected, { ...observed, freeCallSites: [copy] }),
    /Unexpected aggregated CALLS/,
  );
});

test('checkJs follows saved and returned calls by declaration beside direct calls', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'gitnexus-js-returned-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(
    path.join(root, 'app.js'),
    `function run(){ return 1; }
function pick(){return run}
export function execute(){const saved=pick();return run()+saved()+pick()()}
export function copied(){const alias=run;return alias()}
export function shadow(){function run(){return 2} return pick()()+run()}
export function same(){const Alias=run; {const run=Alias; return run()}}`,
  );
  const names = new Set(['run', 'pick']);
  const files = ['app.js'];
  const fixture = { project: 'returned', root, names, files, sites: 10, edges: 7 };
  const expected = javascriptReport(fixture);
  const observed = await javascriptGraphReport(root, names, files);
  checkReports(fixture, expected, observed);
  checkJavaScriptPublications(expected, observed);
  const indirect = expected.publishedCalls.filter((call) => call.alias || call.calledResult);
  assert.deepEqual(
    indirect.map(({ start, end, target, alias, calledResult }) => [
      start,
      end,
      target,
      alias?.start ?? calledResult.end,
    ]),
    [
      ['3:58', '3:65', 'app.js#1:0', '3:32'],
      ['3:66', '3:74', 'app.js#1:0', '3:72'],
      ['4:48', '4:55', 'app.js#1:0', '4:31'],
      ['5:57', '5:65', 'app.js#1:0', '5:63'],
      ['6:65', '6:70', 'app.js#1:0', '6:47'],
    ],
  );
  const check = (edges) => checkJavaScriptPublications(expected, { ...observed, edges });
  const { edges } = observed;
  const outer = edges.find((edge) => edge.site?.end === '3:74');
  assert.ok(outer);
  const rest = edges.filter((edge) => edge !== outer);
  assert.throws(() => check(rest), /Missing published/);
  assert.throws(() => check([...edges, outer]), /Duplicate published/);
  assert.throws(() => check([...rest, { ...outer, to: 'app.js#5:25' }]), /Unexpected published/);
  assert.throws(() => check([...rest, { ...outer, from: 'app.js#5:7' }]), /Unexpected published/);
});

test('checkJs separates a literal element alias from direct calls and runtime keys', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'gitnexus-js-bracket-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = ['app.js'];
  const names = new Set(['selected']);
  writeFileSync(
    path.join(root, 'app.js'),
    `function selected() {}
const registry = {run:selected};
export function bracket(){selected();{const selected=registry['run'];selected();}}
export function template(){selected();{const selected=registry[\`run\`];selected();}}
`,
  );
  const reference = javascriptReport({ root, files, names });
  assert.deepEqual(reference.diagnostics, []);
  assert.deepEqual(
    reference.publishedCalls.map((call) => call.alias?.start),
    [undefined, '3:44', undefined, '4:45'],
  );
  const observed = await javascriptGraphReport(root, names, files);
  checkJavaScriptPublications(reference, observed);
  assert.equal(observed.freeCallSites.length, 2);
  writeFileSync(
    path.join(root, 'app.js'),
    `function selected() {}
const registry = {run:selected};
export function runtime(key){const selected=registry[key];selected();}`,
  );
  assert.throws(() => javascriptReport({ root, files, names }), /Missing checker evidence/);
});

test('a JavaScript named import and namespace call need separate publication evidence', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'gitnexus-js-member-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, 'target.js'), 'export function open() {}');
  writeFileSync(
    path.join(root, 'app.js'),
    `import { open } from './target.js';
import * as Tools from './target.js';
export function use() { open(); Tools.open(); Tools['open'](); (Tools.open)(); Tools.open?.(); }
export function annotated() {
  (/** @satisfies {typeof open} */ (Tools.open))();
  (/** @type {typeof Tools.open} */ (Tools.open))();
}
`,
  );
  const files = ['app.js', 'target.js'];
  const names = new Set(['open']);
  const fixture = { project: 'named-and-namespace', root, files, names, sites: 7, edges: 2 };
  const expected = javascriptReport(fixture);
  const { publishedCalls } = expected;
  const observed = await javascriptGraphReport(root, names, files);
  const { freeCallSites } = observed;
  checkReports(fixture, expected, observed);
  checkJavaScriptPublications(expected, observed);
  assert.deepEqual(freeCallSites, [publishedCalls[0]]);
  assert.deepEqual(
    publishedCalls.map(({ start, end, member }) => [start, end, Boolean(member)]),
    [
      ['3:24', '3:30', false],
      ['3:32', '3:44', true],
      ['3:46', '3:61', true],
      ['3:63', '3:77', true],
      ['3:79', '3:93', true],
      ['5:2', '5:50', true],
      ['6:2', '6:51', true],
    ],
  );
  assert.throws(
    () =>
      checkJavaScriptPublications(expected, { ...observed, freeCallSites: [publishedCalls[1]] }),
    /Unexpected aggregated CALLS/,
  );
  assert.throws(
    () => checkJavaScriptPublications(expected, { edges: observed.edges }),
    /Missing JavaScript free-call sites/,
  );

  // Both callers still reach open and each lexical binding is unchanged.
  // The published call at each swapped range belongs to the wrong function.
  const swapped = structuredClone(observed);
  const first = swapped.edges.find(({ site }) => site?.start === '3:32');
  const second = swapped.edges.find(({ site }) => site?.start === '5:2');
  assert.ok(first && second && first.from !== second.from);
  [first.from, second.from] = [second.from, first.from];
  checkReports(fixture, expected, swapped);
  await assert.rejects(
    checkProjects(
      [fixture],
      () => expected,
      () => swapped,
      checkJavaScriptPublications,
    ),
    (error) =>
      error instanceof AggregateError &&
      /Unexpected published CALLS/.test(error.errors[0].cause.message),
  );
});

test('checkJs rejects erased JSDoc imports before accepting recovery signatures', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'gitnexus-js-import-types-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(
    path.join(root, 'lib.js'),
    [
      '/** @param {TemplateStringsArray} parts */',
      'export function tag(parts) { return parts[0]; }',
      '/** @param {TemplateStringsArray} parts */',
      'export function live(parts) { return parts[0]; }',
      'export function Widget() { return null; }',
      'export class Holder { static render() { return null; } }',
      'export const tags = { tag };',
    ].join('\n'),
  );
  writeFileSync(
    path.join(root, 'app.jsx'),
    [
      '/** @import { tag, tag as once, Widget, tags as Alias } from "./lib.js" */',
      '/** @import * as NS from "./lib.js" */',
      'import { live } from "./lib.js";',
      'export function hidden() { return tag`bad`; }',
      'export function visible() { return live`good`; }',
      'export function grouped() { return (once)`bad`; }',
      'export function qualified() { return NS.tag`wrong`; }',
      'export function groupedReceiver() { return (NS)["tag"]`wrong`; }',
      'export function component() { return <Widget />; }',
      'export function ordinary() { return Widget(); }',
      'export function deep() { return (NS).Holder.render(); }',
      'export function throughAlias() { return Alias.tag`erased`; }',
      'class Tags {',
      '  /** @param {TemplateStringsArray} parts */',
      '  tag(parts) { return parts[0]; }',
      '}',
      'export function local() { const NS = new Tags(); return NS.tag`live`; }',
      '/** @param {Tags} Alias */',
      'export function localAlias(Alias) { return Alias.tag`live`; }',
      'export function groupedTag() { return (NS.tag)`bad`; }',
    ].join('\n'),
  );
  const files = ['app.jsx', 'lib.js'];
  const names = new Set(['tag', 'once', 'live', 'Widget', 'render']);
  const fixture = {
    project: 'erased-jsdoc-imports',
    root,
    files,
    names,
    sites: 12,
    edges: 3,
    diagnostics: [
      'app.jsx:4:34 TS1361',
      'app.jsx:6:36 TS1361',
      'app.jsx:7:37 TS1361',
      'app.jsx:8:44 TS1361',
      'app.jsx:9:38 TS1361',
      'app.jsx:10:36 TS1361',
      'app.jsx:11:33 TS1361',
      'app.jsx:12:40 TS1361',
      'app.jsx:20:39 TS1361',
    ],
  };
  const expected = javascriptReport(fixture);
  const observed = await javascriptGraphReport(root, names, files);
  checkReports(fixture, expected, observed);
  checkJavaScriptPublications(expected, observed);
  assert.deepEqual(observed.freeCallSites, [
    { file: 'app.jsx', start: '5:35', end: '5:45', caller: 'app.jsx#5:7', target: 'lib.js#4:7' },
  ]);
});
