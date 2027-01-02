import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { test } from 'node:test';
import {
  assertEvidence,
  auditProject,
  productEvidence,
  projectContracts,
} from '../../../js-ts-matrix.mjs';
import type { syntaxInventory } from '../../../native/syntax.mjs';
import { relations } from '../../../typescript/compiler-report.mjs';

test('JSX call evidence retains full ranges, owner positions and the parsed source', async () => {
  const syntax: Record<string, ReturnType<typeof syntaxInventory>> = {};
  const row = await auditProject('compiler-conformance/javascript-language-forms', syntax);
  assert.equal(row.parserStatus, 'PASS', row.parserError);
  assert.equal(row.graphStatus, 'PASS', row.graphError);
  assert.equal(row.status, 'PASS');
  const source = row.sources['components.jsx'];
  assert.equal(source.root, 'program');
  assert.match(source.text, /<Panel><\/Panel>/);
  const element = syntax.javascript.examples.jsx_element;
  assert.equal(element.project, row.project);
  assert.equal(element.file, 'components.jsx');
  assert.equal(source.text.slice(element.start, element.end), '<Panel></Panel>');
  assert.deepEqual(Object.keys(syntax), ['javascript']);
  const sites = [
    ['2:33', '2:42', 'components.jsx#1:7'],
    ['3:32', '3:39', 'components.jsx#2:7'],
  ];
  for (const report of [row.expected, row.actual]) {
    assert.deepEqual(
      report.CALLS.sites
        .filter((site) => site.file === 'components.jsx')
        .map(({ start, end, target }) => [start, end, target]),
      sites,
    );
  }
});

test('the matrix retains both selected signatures and verified executable alternatives', async () => {
  const row = await auditProject('lang-resolution/typescript-callable-alternatives');
  assert.equal(row.status, 'PASS', row.graphError);
  assert.equal(row.expected.CALLS.sites.length, 9);
  assert.equal(row.expected.publishedCalls.length, 9);
  assert.equal(row.callableOrigins.length, 11);
  assert.equal(row.executableCalls.publishedCalls.length, 10);
  assert.equal(row.publishedCalls.length, 10);
  const targets = (sites: { start: string; target: string }[]) =>
    sites
      .filter((site) => site.start === '33:8')
      .map((site) => site.target)
      .sort();
  assert.equal(targets(row.expected.CALLS.sites).length, 1);
  assert.deepEqual(targets(row.executableCalls.sites), [
    'sweep/index.ts#4:7',
    'sweep/index.ts#5:7',
  ]);
});

test('the matrix retains wrapper signatures, lexical callers and object keys', async () => {
  const row = await auditProject('lang-resolution/typescript-hoc-wrapped');
  assert.equal(row.status, 'PASS', row.graphError);
  assert.equal(row.expected.publishedCalls.length, 60);
  assert.equal(row.executableCalls.publishedCalls.length, 63);
  assert.equal(row.callbackEvidence.definitions.length, 12);
  assert.equal(row.callbackEvidence.callers.length, 15);
  const target = (sites: { file: string; start: string; target: string }[]) =>
    sites.find((site) => site.file === 'src/block-callables.ts' && site.start === '9:2')?.target;
  assert.equal(target(row.expected.CALLS.sites), 'src/block-callables.ts#4:18');
  assert.equal(target(row.executableCalls.sites), 'src/block-callables.ts#8:26');
  assert.equal(row.actual.CALLABLE_PROPERTIES.sites.length, 1);
  assert.equal(row.callbackProperties.sites.length, 2);
  assert.deepEqual(row.callbackProperties.sites.at(-1), {
    file: 'src/forward-ref.tsx',
    start: '23:22',
    end: '29:1',
    owner: 'src/forward-ref.tsx',
    target: 'src/forward-ref.tsx#15:2',
    status: 'resolved',
  });
});

test('the matrix separates repeated JavaScript calls from the one stored edge', async () => {
  const row = await auditProject('compiler-conformance/javascript-promise-receivers');
  assert.equal(row.status, 'PASS', row.graphError);
  const calls = [
    ['5:9', '5:15'],
    ['6:23', '6:29'],
    ['11:18', '11:24'],
  ].map(([start, end]) => ({
    file: 'app.js',
    start,
    end,
    caller: 'app.js#4:7',
    target: 'server.js#3:7',
  }));
  assert.deepEqual(
    row.expected.publishedCalls.filter((call) => call.target === 'server.js#3:7'),
    calls,
  );
  assert.deepEqual(row.freeCallSites, calls);
  assert.deepEqual(
    row.publishedCalls.filter((edge) => !edge.site),
    [{ from: 'app.js#4:7', to: 'server.js#3:7' }],
  );
});

test('TS declaration files and TSX have independent concrete grammar inventories', async () => {
  const syntax: Record<string, ReturnType<typeof syntaxInventory>> = {};
  const row = await auditProject('compiler-conformance/typescript-script-auto-jsx', syntax);
  assert.equal(row.status, 'PASS', row.graphError);
  const { typescript, tsx } = syntax;
  assert.equal(typescript.examples.interface_declaration.file, 'jsx.d.ts');
  assert.ok(!Object.hasOwn(typescript.examples, 'jsx_self_closing_element'));
  assert.ok(!typescript.unseen.includes('jsx_self_closing_element'));
  const jsx = tsx.examples.jsx_self_closing_element;
  assert.equal(jsx.file, 'definitions.tsx');
  assert.equal(row.sources[jsx.file].text.slice(jsx.start, jsx.end), '<div />');
  assert.ok(tsx.unseen.includes('interface_declaration'));
});

test('declaration variants preserve each caller, range and target across module modes', async () => {
  const row = await auditProject('compiler-conformance/typescript-module-declarations');
  assert.equal(row.status, 'PASS', row.graphError ?? row.parserError ?? row.providerError);
  const expected = [
    ['entry.cts', '5:9', '5:15', 'entry.cts#4:7', 'publish.cts#1:7'],
    ['entry.cts', '5:18', '5:25', 'entry.cts#4:7', 'shape.d.cts#1:15'],
    ['entry.cts', '10:9', '10:19', 'entry.cts#8:7', 'publish.mts#1:7'],
    ['entry.mts', '4:9', '4:15', 'entry.mts#3:7', 'shape.d.mts#1:15'],
    ['entry.ts', '7:9', '7:16', 'entry.ts#6:7', 'shape.d.ts#1:15'],
    ['entry.ts', '7:19', '7:23', 'entry.ts#6:7', 'shape.d.mts#1:15'],
    ['entry.ts', '7:26', '7:34', 'entry.ts#6:7', 'shape.d.cts#1:15'],
    ['entry.ts', '7:37', '7:46', 'entry.ts#6:7', 'publish.mts#1:7'],
  ].sort();
  // The dynamic import's member call has a stored span. Free calls publish before aggregation.
  const published = [
    ...row.freeCallSites,
    ...row.publishedCalls
      .filter((edge) => edge.site)
      .map(({ site, from, to }) => ({ ...site, caller: from, target: to })),
  ];
  for (const calls of [row.expected.publishedCalls, published]) {
    const tuples = calls.map(({ file, start, end, caller, target }) => [
      file,
      start,
      end,
      caller,
      target,
    ]);
    assert.deepEqual(tuples.sort(), expected);
  }
});

test('invalid union members require an unresolved binding at every rejected call', async () => {
  const row = await auditProject('compiler-conformance/typescript-union-instance-members');
  assert.equal(row.status, 'PASS', row.graphError ?? row.parserError ?? row.providerError);
  assert.ok(row.checks.includes('REJECTED_CALLS'));
  assert.deepEqual(row.diagnostics, [
    'dispatch.ts:25:15 TS2339',
    'dispatch.ts:39:15 TS2349',
    'dispatch.ts:55:81 TS2349',
    'dispatch.ts:96:15 TS2349',
  ]);
  assert.deepEqual(row.expectedDiagnostics, row.diagnostics);
  assert.deepEqual(row.expected.uncheckedMemberSites, []);
  const rejected = [
    ['25:9', '25:23'],
    ['39:9', '39:31'],
    ['55:75', '55:89'],
    ['96:9', '96:30'],
  ].map(([start, end]) => ({ file: 'dispatch.ts', start, end, status: 'unresolved' }));
  for (const report of [row.expected, row.actual]) {
    assert.deepEqual(
      report.REJECTED_CALLS.sites.toSorted((a, b) => a.start.localeCompare(b.start)),
      rejected,
    );
    // Valid calls to the same member names retain their selected declarations.
    const targets = new Map(report.CALLS.sites.map(({ start, target }) => [start, target]));
    assert.equal(report.CALLS.sites.length, 11);
    assert.equal(targets.get('23:52'), 'dispatch.ts#11:2');
    assert.equal(targets.get('93:70'), 'dispatch.ts#67:2');
  }
});

test('every registered compiler project has a complete matrix contract', () => {
  for (const { project, contract, reference, checks } of projectContracts()) {
    assert.ok(typeof contract === 'string' && contract.trim(), 'Missing contract for ' + project);
    assert.ok(URL.canParse(reference), 'Missing reference for ' + project);
    assert.ok(Array.isArray(checks) && checks.length, 'Missing checks for ' + project);
    assert.equal(new Set(checks).size, checks.length, 'Duplicate checks for ' + project);
    for (const relation of checks)
      assert.ok(relations.includes(relation), 'Unknown relation ' + relation + ' for ' + project);
  }
});

test('every JavaScript and TypeScript resolution suite has an audit contract', () => {
  const files = new Set<string>(
    productEvidence([]).contracts.flatMap(({ evidence }) => evidence.map(({ test }) => test)),
  );
  const suites = ['javascript', 'typescript'].flatMap((provider) => {
    const directory = provider + '/test/resolution/';
    return readdirSync(new URL('../../../' + directory, import.meta.url))
      .filter((name) => name.endsWith('.test.ts'))
      .map((name) => directory + name);
  });
  assert.deepEqual(
    new Set([...files].filter((name) => name.includes('/test/resolution/'))),
    new Set(suites),
  );
});

test('product contracts require fresh, complete, nonempty evidence for every named suite', () => {
  const missing = productEvidence([]);
  assert.ok(missing.contracts.length > 0);
  assert.ok(missing.contracts.every(({ status }) => status === 'BLOCKED'));
  const tests = new Set<string>(
    missing.contracts.flatMap(({ evidence }) => evidence.map(({ test }) => test)),
  );
  const required = missing.contracts.flatMap(({ evidence }) => evidence);
  const results = [...tests].map((test) => {
    const cases = required
      .filter((item) => item.test === test)
      .flatMap((item) => item.required ?? []);
    if (!cases.length) cases.push('unrelated control');
    return { test, success: true, counts: { tests: cases.length, passed: cases.length }, cases };
  });
  const complete = { results, failures: [] };
  assert.ok(productEvidence([complete]).contracts.every(({ status }) => status === 'PASS'));
  assert.throws(() => productEvidence([complete, complete]), /Duplicate product receipt/);
  const failed = results[0].test;
  const scoped = productEvidence([{ results, failures: ['Empty suite'], failureFiles: [failed] }]);
  for (const { evidence, status } of scoped.contracts) {
    const depends = evidence.some(({ test }) => test === failed);
    assert.equal(status, depends ? 'FAIL' : 'PASS');
  }
  for (const counts of [
    { tests: 0, passed: 0 },
    { tests: 2, passed: 1, skipped: 1 },
  ]) {
    const incomplete = productEvidence([{ results: [{ ...results[0], counts }], failures: [] }]);
    assert.equal(incomplete.contracts[0].status, 'FAIL');
  }
  assert.equal(
    productEvidence([{ results, failures: ['Empty suite'] }]).contracts[0].status,
    'FAIL',
  );
});

test('a passing file cannot prove a missing feature case in the same suite', () => {
  const test = 'javascript/test/resolution/runtime-receivers.test.ts';
  const dynamic = ['dynamic.js', 'dynamic.ts'].map(
    (file) => 'keeps arguments and key evaluation without guessing a dynamic callee in ' + file,
  );
  function builtIns(cases?: string[]) {
    const counts = { tests: 2, passed: 2 };
    const result = { test, counts, success: true, cases };
    const report = productEvidence([{ results: [result], failures: [] }]);
    return report.contracts.find(
      ({ feature }) => feature === 'Built-in calls and completed proposals',
    );
  }
  assert.equal(builtIns(dynamic)?.status, 'BLOCKED');
  assert.equal(builtIns()?.status, 'BLOCKED');
  assert.equal(builtIns(['only one case'])?.status, 'FAIL');
  const expected = ['dynamic.js', 'dynamic.ts'].map(
    (file) => 'keeps calls in arguments to built-ins and honors a local shadow in ' + file,
  );
  assert.equal(builtIns(expected)?.status, 'PASS');
});

function requireEveryCase(feature: string, names: string[]) {
  const contract = productEvidence([]).contracts.find((item) => item.feature === feature);
  assert.ok(contract);
  for (const omitted of names) {
    const results = contract.evidence.map(({ test, required }) => {
      const cases = ['unrelated control', ...required.filter((name) => name !== omitted)];
      return { test, success: true, counts: { tests: cases.length, passed: cases.length }, cases };
    });
    const report = productEvidence([{ results, failures: [] }]);
    const current = report.contracts.find((item) => item.feature === feature);
    assert.equal(current?.status, 'BLOCKED', omitted);
    assert.deepEqual(
      current.evidence.flatMap(({ missing }) => missing),
      [omitted],
    );
  }
}

test('the audit requires its negative controls by name', () => {
  requireEveryCase('Nested declarations and shadowing', [
    'distinguishes recursion from a call touching the end of a local declaration',
    'owns an adjacent call in the enclosing JavaScript function',
  ]);
  requireEveryCase('ASI and export boundaries', [
    'a comment after non-ASCII or control whitespace ends a restricted production in js',
    'a comment after non-ASCII or control whitespace ends a restricted production in ts',
    'a constructor after a bare return cannot supply the next receiver in js',
    'a constructor after a bare return cannot supply the next receiver in ts',
    'exposes restricted productions after a short first line in js',
    'exposes restricted productions after a short first line in ts',
  ]);
  requireEveryCase('Legacy script syntax', [
    'ends HTML open comments at the first line terminator without shifting live calls',
    'keeps strict directives after HTML comments in the directive prologue',
    'treats an HTML open marker following a declaration as a Script comment',
    'distinguishes imports and assignment targets inside a split HTML comment from real code',
    'checks assignment targets only after finding the end of a legacy comment',
  ]);
  requireEveryCase('Class and prototype dispatch', [
    'static initialization replaces only the written method in .js',
    'static initialization replaces only the written method in .ts',
  ]);
  requireEveryCase('ESM and CommonJS', [
    'keeps CommonJS class expressions on their assigned properties in .js',
    'keeps CommonJS class expressions on their assigned properties in .ts',
    'keeps unassigned local classes private while retaining real CommonJS stores',
    'uses root exports across a package boundary only through an explicit link',
    'separates root self-exports from linked dependencies and keeps compiler paths literal',
  ]);
  requireEveryCase('Reference and audit controls', [
    'malformed product receipts cannot satisfy a contract',
    'published calls retain the compiler target at each stored call range',
    'observes the Test262 goal, mode and parse phase without executing the test',
  ]);
  requireEveryCase('Callbacks, closures and callable aliases', [
    'conditional call sites preserve every supported branch and exclude comparison operands',
    'callback ownership follows the named function and keeps adjacent actions separate',
    'wrapped call sites preserve lexical bindings and group sibling callbacks by initializer',
  ]);
});

test('the matrix rejects an empty oracle even when both producers report no edges', () => {
  assert.throws(
    () => assertEvidence({ CALLS: { sites: [], edges: [] } }, ['CALLS']),
    /Empty oracle/,
  );
  assert.throws(() => assertEvidence({}, []), /No compiler observations/);
  assert.throws(() => assertEvidence({}, ['CALL']), /Unknown relation/);
});

test('a reporter failure affects only its file when the batch proves the origin', () => {
  const results = ['good', 'empty'].map((test) => ({
    test,
    success: true,
    counts: { tests: 1, passed: 1 },
  }));
  const batch = { results, failures: ['Empty suite: omitted'] };
  const scoped = productEvidence([{ ...batch, failureFiles: ['empty'] }]);
  assert.deepEqual(
    scoped.files.map(({ status }) => status),
    ['PASS', 'FAIL'],
  );
  assert.deepEqual(scoped.failures, [{ test: 'empty', message: batch.failures[0] }]);
  for (const failureFiles of [[], [null], ['absent'], ['good', 'empty']]) {
    const unscoped = productEvidence([{ ...batch, failureFiles }]);
    assert.ok(unscoped.files.every(({ status }) => status === 'FAIL'));
    assert.deepEqual(unscoped.failures, [{ test: null, message: batch.failures[0] }]);
  }
});

test('unrelated type annotations cannot discharge a property-read contract', async () => {
  const row = await auditProject('lang-resolution/typescript-alias-fields');
  assert.equal(row.status, 'PASS', row.graphError);
  assert.ok(row.checks.includes('PROPERTY_READS'));
  assert.throws(
    () => assertEvidence({ ...row.expected, PROPERTY_READS: { sites: [], edges: [] } }, row.checks),
    /Empty oracle for PROPERTY_READS/,
  );
});

test('malformed product receipts cannot satisfy a contract', () => {
  const test = productEvidence([]).contracts[0].evidence[0].test;
  const counts = { tests: 1, passed: 1 };
  for (const result of [
    { test, success: 'false', counts },
    { test, success: true, counts: { tests: '1', passed: '1' } },
    { test, success: true, counts: { tests: 0.5, passed: 0.5 } },
    { test, success: true, counts: { ...counts, failed: null } },
  ]) {
    const report = productEvidence([{ results: [result], failures: [] }]);
    assert.equal(report.contracts[0].status, 'FAIL');
  }
});

test('the matrix retains function type signatures separately from executable calls', async () => {
  const row = await auditProject('lang-resolution/typescript-hof-callbacks');
  assert.equal(row.status, 'PASS', row.graphError);
  assert.equal(row.expected.CALLS.sites.length, 20);
  const file = 'src/query-hook.ts';
  const site = { file, start: '8:9', end: '8:23' };
  const target = file + '#16:13';
  const from = file + '#7:24';
  // The signature on opts describes the call. The argument supplies its body.
  for (const { sites } of [row.actual.CALLS, row.executableCalls]) {
    const matches = sites.filter(
      (s: { file: string; start: string }) => s.file === file && s.start === site.start,
    );
    assert.equal(sites.length - matches.length, 15);
    assert.deepEqual(matches, [{ ...site, status: 'resolved', target }]);
  }
  assert.deepEqual(
    row.publishedCalls.filter((edge: { from: string }) => edge.from === from),
    [{ from, to: target, site, declaration: target }],
  );
  assert.deepEqual(
    row.declaredEvidence.inputs.filter(
      (item: { file: string; property?: string }) =>
        item.file === file && item.property === 'queryFn',
    ),
    [{ file, source: '16:13-16:30', call: '15:2-18:4', index: 0, property: 'queryFn' }],
  );
  assert.equal(row.actual.PARAMETER_CALLS.sites.length, 1);
  assert.deepEqual(
    row.expected.declaredCallbacks
      .map(
        ({ signature }: { signature: { file: string; start: string } }) =>
          signature.file + '#' + signature.start,
      )
      .sort(),
    [
      'src/query-hook.ts#7:45',
      'src/store.ts#10:23',
      'src/store.ts#10:29',
      'src/store.ts#10:29',
      'src/store.ts#10:29',
    ],
  );
  assert.deepEqual(row.declaredEvidence.owners['src/store.ts#20:23'], ['StateCreator']);
  assert.equal(
    row.declaredEvidence.calls.filter(({ name }: { name: string }) => name === 'set').length,
    3,
  );
});
