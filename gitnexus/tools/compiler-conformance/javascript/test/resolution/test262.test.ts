import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SupportedLanguages } from 'gitnexus-shared';
import { getLanguageGrammar } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import { auditTest262 } from '../../test262.mjs';
import type { syntaxInventory } from '../../../native/syntax.mjs';

function range(text: string, kind: string, token: string, start = 0) {
  const at = text.indexOf(token, start);
  assert.notEqual(at, -1, token);
  return kind + '@' + at + '..' + (at + token.length);
}

test('observes the Test262 goal, mode and parse phase without executing the test', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'gitnexus-test262-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const language = path.join(root, 'test/language');
  mkdirSync(language, { recursive: true });
  mkdirSync(path.join(root, 'test/annexB'));
  writeFileSync(
    path.join(root, 'features.txt'),
    'experimental\n## Standard language features\nclass',
  );
  function fixture(file: string, metadata: string, code: string) {
    const source = '/*---\n' + metadata + '\n---*/\n' + code;
    writeFileSync(path.join(language, file), source);
    return source;
  }
  fixture('both.js', 'features: [class]', 'class C { static { throw new Error(); } }');
  fixture(
    'module.js',
    'flags: [module]\nnegative: { phase: resolution, type: SyntaxError }',
    'import { missing } from "./missing_FIXTURE.js"; await missing();',
  );
  fixture('raw.js', 'flags: [raw]', 'with ({}) {}');
  fixture(
    'strict.js',
    'flags: [onlyStrict]\nnegative: { phase: parse, type: SyntaxError }',
    'with ({}) {}',
  );
  fixture(
    'syntax.js',
    'flags: [noStrict]\nnegative: { phase: parse, type: SyntaxError }',
    'let x = ;',
  );
  fixture('future.js', 'features: [experimental]\nflags: [noStrict]', 'f();');
  writeFileSync(path.join(language, 'missing_FIXTURE.js'), 'export const other = 0;');

  const { files, variants } = await auditTest262(root);
  assert.equal(files, 6);
  assert.deepEqual(
    variants.map(({ file, mode, expected, actual, babel, status }) => [
      path.basename(file),
      mode,
      expected,
      actual,
      babel,
      status,
    ]),
    [
      ['both.js', 'script', 'accept', 'accept', 'accept', 'PASS'],
      ['both.js', 'strict', 'accept', 'accept', 'accept', 'PASS'],
      ['future.js', 'script', 'accept', 'accept', 'accept', 'PASS'],
      ['module.js', 'module', 'accept', 'accept', 'accept', 'PASS'],
      ['raw.js', 'script', 'accept', 'accept', 'accept', 'PASS'],
      ['strict.js', 'strict', 'reject', 'accept', 'reject', 'FAIL'],
      ['syntax.js', 'script', 'reject', 'recover', 'reject', 'PASS'],
    ],
  );
  assert.equal(variants[2].group, 'proposal');
  assert.equal(variants[3].phase, 'resolution');
  assert.equal(variants[3].verdict, 'PASS');
  assert.equal(variants[5].babelReason, 'StrictWith');
  assert.equal(variants[5].verdict, 'FAIL');
  assert.equal(variants[5].ast, undefined);
  assert.equal(variants[5].negativeType, 'SyntaxError');
  assert.deepEqual(variants[4].flags, ['raw']);
  assert.equal(variants[6].verdict, 'PASS');
  assert.deepEqual(variants[6].issues, [
    { type: 'ERROR', missing: false, line: 5, column: 6, endLine: 5, endColumn: 7 },
  ]);

  fixture(
    'strict-syntax.js',
    'flags: [onlyStrict]\nnegative: { phase: parse, type: SyntaxError }',
    'if (ok) {',
  );
  fixture('generator.js', 'flags: [noStrict]', 'class C { field\n*items() {} }');
  const calls = fixture(
    'calls.js',
    'flags: [onlyStrict]',
    'class C { field\n*items() { yield new Item(tag`ok`, read()); } }',
  );
  const names = fixture(
    'names.js',
    'flags: [noStrict]',
    'function yield() {} const obj = {yield}; yield();',
  );
  const bindings = fixture(
    'bindings.js',
    'flags: [module]',
    `/* 🧪 */ import Main, { Input as Local } from "pkg";
import * as Package from "pkg";
export { Local as Output };
export * as Namespace from "pkg";
export { "source:key" as "public:key" } from "pkg";
class Host { field
*items({ [key]: Value = fallback }, ...Tail) {} }
function* Make([Item]) {}
const Ref = function Inner(Param) {};
const Factory = function* Named() {};
const Kind = class Hidden {};
const Fn = Single => Single;
let [First, , { renamed: Second = spare }, ...Rest] = list;
for (const { Short } of items) {}
for await (let [[,]] of items) {}
for ({ Ignored } of items) {}
try {} catch ({ Reason }) {}`,
  );
  fixture(
    'unbound.js',
    'flags: [onlyStrict]',
    '({ key: target = fallback } = values); for (item of values) {} (function () {}); (class {});',
  );
  const report = await auditTest262(root);
  const generator = report.variants.find(({ file }) => file.endsWith('generator.js'));
  assert.equal(generator.expected, 'accept');
  assert.equal(generator.babel, 'accept');
  assert.equal(generator.actual, 'recover');
  assert.equal(generator.status, 'FAIL');
  assert.equal(generator.reparsed, true);
  assert.equal(generator.provider, 'accept');
  assert.equal(generator.providerStatus, 'PASS');
  assert.equal(generator.verdict, 'FAIL');
  const call = report.variants.find(({ file }) => file.endsWith('/calls.js'));
  const identifier = report.variants.find(({ file }) => file.endsWith('/names.js'));
  const expected = [
    range(calls, 'class', 'C'),
    range(calls, 'class.field', 'field'),
    range(calls, 'class.generator.method', 'items'),
    range(calls, 'yieldExpression', 'yield new Item(tag`ok`, read())'),
    range(calls, 'new', 'new Item(tag`ok`, read())'),
    range(calls, 'tag', 'tag`ok`'),
    range(calls, 'call', 'read()'),
  ].sort();
  assert.deepEqual(call?.ast, { expected, actual: expected, status: 'PASS' });
  const last = names.lastIndexOf('yield');
  const occurrences = [
    range(names, 'function', 'yield'),
    range(names, 'variable', 'obj'),
    range(names, 'object', '{yield}'),
    range(names, 'yield', 'yield'),
    range(names, 'yield', 'yield', names.indexOf('{yield}')),
    range(names, 'yield', 'yield', last),
    range(names, 'call', 'yield()', last),
  ].sort();
  assert.deepEqual(identifier?.ast, { expected: occurrences, actual: occurrences, status: 'PASS' });
  const bound = report.variants.find(({ file }) => file.endsWith('/bindings.js'));
  const declarations = [
    range(bindings, 'importLocal', 'Main'),
    range(bindings, 'imported', 'Input'),
    range(bindings, 'importLocal', 'Local'),
    range(bindings, 'importLocal', 'Package'),
    range(bindings, 'exportSource', 'Local', bindings.indexOf('export')),
    range(bindings, 'exported', 'Output'),
    range(bindings, 'exported', 'Namespace'),
    range(bindings, 'exportSource', '"source:key"'),
    range(bindings, 'exported', '"public:key"'),
    range(bindings, 'class', 'Host'),
    range(bindings, 'class.field', 'field'),
    range(bindings, 'class.generator.method', 'items'),
    range(bindings, 'arrow', 'Single => Single'),
    range(bindings, 'rest', '...Tail'),
    range(bindings, 'rest', '...Rest'),
    range(bindings, 'generator', 'Make'),
    range(bindings, 'functionExpression', 'Inner'),
    range(bindings, 'generatorExpression', 'Named'),
    range(bindings, 'classExpression', 'Hidden'),
    range(bindings, 'catch', 'Reason'),
    range(bindings, 'variablePattern', '[First, , { renamed: Second = spare }, ...Rest]'),
    range(bindings, 'variablePattern', '{ Short }'),
    range(bindings, 'variablePattern', '[[,]]'),
    ...['Value', 'Tail', 'Item', 'Param', 'Single'].map((name) =>
      range(bindings, 'parameter', name),
    ),
    ...['Ref', 'Factory', 'Kind', 'Fn', 'First', 'Second', 'Rest', 'Short'].map((name) =>
      range(bindings, 'variable', name),
    ),
  ].sort();
  assert.deepEqual(bound?.ast, { expected: declarations, actual: declarations, status: 'PASS' });
  const unbound = report.variants.find(({ file }) => file.endsWith('/unbound.js'));
  assert.deepEqual(unbound?.ast, {
    counts: { anonymousFunction: 1, anonymousClass: 1 },
    status: 'PASS',
  });
  const strict = report.variants.find(({ file }) => file.endsWith('strict-syntax.js'));
  assert.deepEqual(strict?.issues, [
    { type: '}', missing: true, line: 5, column: 9, endLine: 5, endColumn: 9 },
  ]);
});

test('separates completed additions without changing Test262 grammar verdicts', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'gitnexus-test262-profile-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'test/language'), { recursive: true });
  mkdirSync(path.join(root, 'test/annexB'));
  writeFileSync(
    path.join(root, 'features.txt'),
    'experimental\nimport-text\n## Standard language features\nexplicit-resource-management\nclass',
  );
  const modes = [
    ['language/base.js', 'class'],
    ['annexB/legacy.js', ''],
    ['language/resource.js', 'explicit-resource-management'],
    ['language/text.js', 'import-text'],
    ['language/mixed.js', 'import-text, experimental'],
  ];
  for (const [file, flags] of modes) {
    const source = '/*---\nfeatures: [' + flags + ']\nflags: [noStrict]\n---*/\nrun();';
    writeFileSync(path.join(root, 'test', file), source);
  }
  writeFileSync(
    path.join(root, 'test/language/negative.js'),
    '/*---\nfeatures: [explicit-resource-management]\nflags: [onlyStrict]\nnegative: { phase: parse, type: SyntaxError }\n---*/\nwith ({}) {}',
  );
  const { profiles, variants } = await auditTest262(root);
  assert.deepEqual(
    variants.map(({ file, group, profile, verdict }) => [
      path.basename(file),
      group,
      profile,
      verdict,
    ]),
    [
      ['legacy.js', 'annexB', 'legacy-script', 'PASS'],
      ['base.js', 'language', 'no-later-flag', 'PASS'],
      ['mixed.js', 'proposal', 'other-proposal', 'PASS'],
      ['negative.js', 'language', 'completed-addition', 'FAIL'],
      ['resource.js', 'language', 'completed-addition', 'PASS'],
      ['text.js', 'proposal', 'completed-addition', 'PASS'],
    ],
  );
  assert.deepEqual(profiles['completed-addition'], {
    valid: 2,
    rawAccepted: 2,
    providerAccepted: 2,
    matchingSpans: 2,
    parseNegatives: 1,
    negativesAccepted: 1,
    failedChecks: 1,
  });
});

test('checks member keys, modifiers and anonymous declarations in the original source', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'gitnexus-test262-declarations-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const language = path.join(root, 'test/language');
  mkdirSync(language, { recursive: true });
  writeFileSync(path.join(root, 'features.txt'), '## Standard language features\n');
  const declaration = `class {
    static #value = 1;
    static {}
    static async *#items() {}
    get [(/* key */ "title")]() {}
    set ["label"](input) {}
  }`;
  const source = `/*---\nflags: [module]\n---*/
  /* 🧪 */ export default ${declaration}
  void ({ get() {}, async() {}, *["field"]() {} });
  void (async function* () {});
  void (x => x);`;
  writeFileSync(path.join(language, 'forms.js'), source);
  const {
    variants: [row],
  } = await auditTest262(root, undefined, { spans: true });
  const site = range.bind(null, source);
  const object = source.indexOf('void');
  const expected = [
    site('anonymousClass', declaration),
    site('class.static.private.field', '#value'),
    site('staticBlock', 'static {}'),
    site('class.static.private.async.generator.method', '#items'),
    site('class.computed.get', '"title"'),
    site('class.computed.set', '"label"'),
    site('parameter', 'input'),
    site('object', '{ get() {}, async() {}, *["field"]() {} }'),
    site('object.method', 'get', object),
    site('object.method', 'async', object),
    site('object.computed.generator.method', '"field"'),
    site('async', 'async', source.indexOf('async function')),
    site('anonymousGenerator', 'async function* () {}'),
    site('arrow', 'x => x'),
    site('parameter', 'x', source.indexOf('x =>')),
  ].sort();
  assert.equal(row.verdict, 'PASS');
  assert.deepEqual(row.ast?.expected, expected);
  assert.deepEqual(row.ast?.actual, expected);
});

test('span evidence identifies the parsed sources and independent parser versions', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'gitnexus-test262-spans-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const language = path.join(root, 'test/language');
  mkdirSync(language, { recursive: true });
  writeFileSync(path.join(root, 'features.txt'), '## Standard language features\n');
  const file = path.join(language, 'call.js');
  const source = '/*---\nflags: [onlyStrict]\n---*/\n/* 🌱 */ read();';
  writeFileSync(file, source);
  const brief = await auditTest262(root);
  const detailed = await auditTest262(root, undefined, { spans: true });
  assert.deepEqual(brief.inputs, detailed.inputs);
  assert.match(detailed.inputs.sha256, /^[a-f0-9]{64}$/);
  for (const name of ['@babel/parser', 'tree-sitter', 'tree-sitter-javascript'])
    assert.match(detailed.inputs.versions[name], /^\d+\.\d+\.\d+/);
  const start = source.indexOf('read');
  const call = ['call@' + start + '..' + (start + 'read()'.length)];
  assert.deepEqual(brief.variants[0].ast, { counts: { call: 1 }, status: 'PASS' });
  assert.deepEqual(detailed.variants[0].ast, {
    counts: { call: 1 },
    status: 'PASS',
    expected: call,
    actual: call,
  });
  writeFileSync(file, source.replace('read', 'next'));
  assert.notEqual((await auditTest262(root)).inputs.sha256, detailed.inputs.sha256);
});

test('the Test262 verdict requires every applicable comparison', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'gitnexus-test262-verdict-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const language = path.join(root, 'test/language');
  mkdirSync(language, { recursive: true });
  writeFileSync(path.join(root, 'features.txt'), '## Standard language features\n');
  // Deliberately omit the parse negative. Both trees look clean but Babel rejects strict with.
  writeFileSync(
    path.join(language, 'unchecked.js'),
    '/*---\nflags: [onlyStrict]\n---*/\nwith ({}) {}',
  );
  const syntax: Record<string, ReturnType<typeof syntaxInventory>> = {};
  const { variants, scope } = await auditTest262(root, syntax);
  assert.equal(variants.length, 1);
  const [row] = variants;
  assert.equal(row.status, 'PASS');
  assert.equal(row.providerStatus, 'PASS');
  assert.equal(row.babelReason, 'StrictWith');
  assert.equal(row.ast?.status, 'BLOCKED');
  assert.equal(row.verdict, 'BLOCKED');
  assert.equal(syntax.javascript.examples.with_statement.verdict, 'BLOCKED');
  assert.match(scope.parseNegatives, /recovery/i);
});

test('compares clean script ASTs including nested await and escaped contextual names', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'gitnexus-test262-clean-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const language = path.join(root, 'test/language');
  mkdirSync(language, { recursive: true });
  writeFileSync(path.join(root, 'features.txt'), 'experimental\n## Standard language features\n');
  writeFileSync(
    path.join(language, 'escaped.js'),
    '/*---\nflags: [onlyStrict]\n---*/\nclass aw\\u0061it {} const y = new A(read(), x?.run());',
  );
  const nestedSource =
    '/*---\nflags: [noStrict]\n---*/\nasync function read() { return await (await ref()).next(); }';
  writeFileSync(path.join(language, 'nested.js'), nestedSource);
  writeFileSync(
    path.join(language, 'proposal.js'),
    '/*---\nflags: [module]\nfeatures: [experimental]\n---*/\nimport defer * as x from "x";',
  );
  const {
    variants: [escaped, nested, proposal],
  } = await auditTest262(root);
  assert.equal(escaped.actual, 'accept');
  assert.equal(escaped.reparsed, false);
  assert.deepEqual(escaped.ast, {
    status: 'PASS',
    counts: { await: 1, call: 2, class: 1, new: 1, 'optional.member': 1, variable: 1 },
  });
  assert.equal(nested.actual, 'accept');
  const expected = [
    range(nestedSource, 'async', 'async'),
    range(nestedSource, 'function', 'read'),
    range(nestedSource, 'awaitExpression', 'await (await ref()).next()'),
    range(nestedSource, 'awaitExpression', 'await ref()'),
    range(nestedSource, 'call', '(await ref()).next()'),
    range(nestedSource, 'call', 'ref()'),
    range(nestedSource, 'member', '(await ref()).next'),
  ].sort();
  assert.deepEqual(nested.ast, { expected, actual: expected, status: 'PASS' });
  assert.equal(proposal.babel, 'reject');
  assert.equal(proposal.ast?.status, 'BLOCKED');
});

test('matches proposal syntax to the feature tags and retains the oracle on grammar errors', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'gitnexus-test262-plugins-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const language = path.join(root, 'test/language');
  mkdirSync(language, { recursive: true });
  writeFileSync(
    path.join(root, 'features.txt'),
    'decorators\nimport-defer\nsource-phase-imports\n## Standard language features\n',
  );
  const cases = [
    ['decorators', '@register class Provider { accessor field; }'],
    ['import-defer', 'import.defer("module");'],
    ['source-phase-imports', 'import.source("asset");'],
  ] as const;
  for (const [tag, text] of cases) {
    writeFileSync(
      path.join(language, tag + '.js'),
      '/*---\nflags: [module]\nfeatures: [' + tag + ']\n---*/\n' + text,
    );
  }
  writeFileSync(
    path.join(language, 'negative.js'),
    '/*---\nflags: [module]\nfeatures: [import-defer]\nnegative: { phase: parse, type: SyntaxError }\n---*/\nimport.defer();',
  );
  const { variants } = await auditTest262(root);
  assert.equal(variants.length, 4);
  for (const [tag, text] of cases) {
    const row = variants.find(({ file }) => file.endsWith('/' + tag + '.js'));
    assert.equal(row.group, 'proposal');
    assert.equal(row.babel, 'accept');
    if (tag === 'decorators') continue;
    const source = readFileSync(path.join(root, row.file), 'utf8');
    const start = source.indexOf(text);
    assert.equal(row.providerStatus, 'FAIL');
    assert.deepEqual(row.ast, {
      status: 'BLOCKED',
      expected: ['call@' + start + '..' + (source.length - 1)],
    });
  }
  const negative = variants.find(({ file }) => file.endsWith('/negative.js'));
  assert.equal(negative.expected, 'reject');
  assert.equal(negative.babel, 'reject');
  assert.equal(negative.babelReason, 'ImportCallArity');
});

test('named syntax evidence excludes parse negatives, damaged programs and strict prefixes', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'gitnexus-test262-syntax-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const language = path.join(root, 'test/language');
  mkdirSync(language, { recursive: true });
  writeFileSync(path.join(root, 'features.txt'), '## Standard language features\n');
  const strict = '/*---\nflags: [onlyStrict]\n---*/\n';
  writeFileSync(path.join(language, 'damaged.js'), strict + 'if (ok) { debugger;');
  writeFileSync(
    path.join(language, 'negative.js'),
    '/*---\nflags: [onlyStrict]\nnegative: { phase: parse, type: SyntaxError }\n---*/\nwith ({}) {}',
  );
  const source = strict + '/* 🧪 */\r\nclass C { field\n*items() {} }';
  writeFileSync(path.join(language, 'repaired.js'), source);
  writeFileSync(path.join(language, 'second.js'), strict + 'class D {}');
  const syntax: Record<string, ReturnType<typeof syntaxInventory>> = {};
  const { variants } = await auditTest262(root, syntax);
  assert.equal(variants[0].providerStatus, 'FAIL');
  assert.equal(variants[1].providerStatus, 'FAIL');
  const { total, observed, examples, unseen } = syntax.javascript;
  assert.equal(total, observed + unseen.length);
  assert.equal(observed, Object.keys(examples).length);
  const labels = getLanguageGrammar(SupportedLanguages.JavaScript)
    .nodeTypeInfo.filter((node) => node.named && !('subtypes' in node))
    .map(({ type }) => type);
  assert.deepEqual([...Object.keys(examples), ...unseen].sort(), labels.sort());
  assert.deepEqual(examples.class_declaration, {
    file: 'test/language/repaired.js',
    mode: 'strict',
    group: 'language',
    reparsed: true,
    verdict: variants[2].verdict,
    start: source.indexOf('class'),
    end: source.length,
  });
  for (const name of ['string', 'string_fragment', 'with_statement', 'debugger_statement', 'class'])
    assert.ok(unseen.includes(name), name);
  assert.ok(!unseen.includes('expression'));
  assert.ok(!Object.hasOwn(examples, 'expression'));
});

test('malformed Test262 metadata cannot create a passing grammar example', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'gitnexus-test262-invalid-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const language = path.join(root, 'test/language');
  mkdirSync(language, { recursive: true });
  writeFileSync(path.join(root, 'features.txt'), '## Standard language features\n');
  for (const metadata of [
    'negative: { phase: early, type: SyntaxError }',
    'negative: { phase: parse }',
    'negative: { type: SyntaxError }',
    'flags: module',
    'flags: [onlyStrict, raw]',
  ]) {
    const source = '/*---\n' + metadata + '\n---*/\nclass Example {}';
    writeFileSync(path.join(language, 'invalid.js'), source);
    await assert.rejects(auditTest262(root), /Invalid Test262 .*invalid\.js/);
  }
});

test('Test262 files without a .js suffix retain their path and both script modes', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'gitnexus-test262-source-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const language = path.join(root, 'test/language');
  mkdirSync(language, { recursive: true });
  writeFileSync(path.join(root, 'features.txt'), '## Standard language features\n');
  const file = 'test/language/forofstatementjs';
  const source = '/*---\nfeatures: [explicit-resource-management]\n---*/\nfor (using _ of g()) {}';
  writeFileSync(path.join(root, file), source);
  writeFileSync(path.join(language, 'helper_FIXTURE'), source);
  writeFileSync(path.join(language, 'README.md'), 'Supporting material.');
  const grammars: Record<string, ReturnType<typeof syntaxInventory>> = {};
  const { files, variants } = await auditTest262(root, grammars);
  assert.equal(files, 1);
  assert.deepEqual(
    variants.map(({ file, mode, providerStatus, ast }) => [
      file,
      mode,
      providerStatus,
      ast?.status,
    ]),
    [
      [file, 'script', 'PASS', 'PASS'],
      [file, 'strict', 'PASS', 'PASS'],
    ],
  );
  assert.equal(grammars.javascript.examples.for_in_statement.file, file);
  writeFileSync(path.join(root, file), '/*---\nnegative: { phase: parse }\n---*/\nf();');
  await assert.rejects(auditTest262(root), /Invalid Test262 .*forofstatementjs/);
});
