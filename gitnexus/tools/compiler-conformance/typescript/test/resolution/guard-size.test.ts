import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { useFixture, type PipelineResult } from '../../../support/fixtures.js';
import { locatedCalls } from '../../../native/graph.mjs';
import { comparePublishedCalls } from '../../check.mjs';
import { compilerReport } from '../../compiler-report.mjs';
import { emitTsScopeCaptures } from '../../../../../dist/core/ingestion/languages/typescript/captures.js';
import { getTsParser } from '../../../../../dist/core/ingestion/languages/typescript/query.js';
import {
  collectCommonJsModuleKind,
  declarationScope,
} from '../../../../../dist/core/ingestion/languages/typescript/module-kind.js';

const owners = `class First { run() {} }
class Second { run() {} }
function isFirst(v: First | Second): v is First { return v instanceof First; }`;

const guardShapes = {
  'left &&': (prefix: string) => '(' + prefix + ' && isFirst(v))',
  'left ||': (prefix: string) => '(' + prefix + ' || isFirst(v))',
  alternating: (prefix: string) => '(isFirst(v) && (' + prefix + ')) && isFirst(v)',
  negated: (prefix: string) => '!!(' + prefix + ' && isFirst(v))',
};

for (const [shape, expand] of Object.entries(guardShapes)) {
  test('visits each nested guard a bounded number of times for ' + shape, (t) => {
    const reads = (terms: number) => {
      let condition = 'isFirst(v)';
      for (let i = 1; i < terms; i++) condition = expand(condition);
      const source = `${owners}
function check(v: First | Second) { ${condition} ${shape.endsWith('||') ? '||' : '&&'} v.run(); }`;
      const tree = getTsParser('guards.ts').parse(source);
      const [binary] = tree.rootNode.descendantsOfType('binary_expression');
      const prototype: typeof binary = Object.getPrototypeOf(binary);
      const lookup = t.mock.method(prototype, 'childForFieldName');
      try {
        emitTsScopeCaptures(source, 'guards.ts', tree);
        return lookup.mock.calls.filter(({ arguments: args }) => args[0] === 'operator').length;
      } finally {
        lookup.mock.restore();
      }
    };
    const small = reads(16);
    const large = reads(64);
    assert.ok(small > 0 && large <= 5 * small, `operator reads grew from ${small} to ${large}`);
  });
}

function assertLinearUnionReads(t: TestContext, sourceFor: (names: string[]) => string) {
  const reads = (count: number) => {
    const names = Array.from({ length: count }, (_, i) => 'A' + i);
    const source = sourceFor(names);
    const tree = getTsParser('switch.ts').parse(source);
    const [union] = tree.rootNode.descendantsOfType('union_type');
    const prototype: typeof union = Object.getPrototypeOf(union);
    const access = t.mock.getter(prototype, 'namedChildren');
    try {
      emitTsScopeCaptures(source, 'switch.ts', tree);
      return access.mock.calls.filter(
        ({ this: node }) => (node as typeof union).type === 'union_type',
      ).length;
    } finally {
      access.mock.restore();
    }
  };
  const small = reads(16);
  const large = reads(64);
  assert.ok(small > 0 && large <= 5 * small, `union reads grew from ${small} to ${large}`);
}

test('a discriminant switch reads the inline union once per binding', (t) => {
  assertLinearUnionReads(
    t,
    (
      names,
    ) => `${names.map((name) => `interface ${name} { kind: "${name}"; run(): void }`).join('\n')}
function check(v: ${names.join(' | ')}) {
  switch (v.kind) {
    ${names.map((name) => `case "${name}": return v.run();`).join('\n')}
  }
}`,
  );
});

test('repeated calls after a write keep inline union reads linear', (t) => {
  assertLinearUnionReads(
    t,
    (names) => `${names.map((name) => `class ${name} { run() {} }`).join('\n')}
function check(v: ${names.join(' | ')}) {
  v = new A0();
  ${names.map(() => 'v.run();').join('\n')}
}`,
  );
});

// Equal instance signatures make the negative branch unreachable. Keep
// those source examples and add a discriminant where Second must survive.
const grouped = `class First { ok() { return true; } }
class Second { ok() { return false; } }
function isFirst(v: First | Second): v is First { return v instanceof First; }
function accept(v: First | Second) { ((/* group */ isFirst(v) && v.ok())) && v.ok(); }
function reject(v: First | Second) { ((isFirst(v) || v.ok())) || v.ok(); }
function inverted(v: First | Second) { !(!isFirst(v) || !v.ok()) && v.ok(); }
function mixed(v: First | Second) { isFirst(v) || (v.ok() && v.ok()); }`;
const repeated = `${owners}
export function consume(v: First | Second) {
  ${'if (isFirst(v)) return;\n'.repeat(96)}
  v.run();
}`;

function distinctOwners(source: string) {
  return source
    .replace('class First {', 'class First { readonly tag = 1;')
    .replace('class Second {', 'class Second { readonly tag = 2;');
}

function assertGuardSites(
  { graph, repoPath, usedWorkerPool }: PipelineResult,
  diagnostics: string[] = [],
) {
  const sites = locatedCalls(graph, new Set(['ok', 'run']));
  if (usedWorkerPool) {
    const { CALLS, publishedCalls } = compilerReport(repoPath, diagnostics);
    const members = CALLS.sites.flatMap((site, i) =>
      publishedCalls[i].member ? [{ ...site, caller: publishedCalls[i].caller }] : [],
    );
    comparePublishedCalls(members, sites, []);
  }
  return sites;
}

test('guards apply both inside the grouped prefix and to its continuation on replay', async () => {
  await assertCachedCalls(
    { 'app.ts': distinctOwners(grouped) },
    [
      'Function:app.ts:accept -> Function:app.ts:isFirst',
      'Function:app.ts:accept -> Method:app.ts:First.ok#0',
      'Function:app.ts:accept -> Method:app.ts:First.ok#0',
      'Function:app.ts:inverted -> Function:app.ts:isFirst',
      'Function:app.ts:inverted -> Method:app.ts:First.ok#0',
      'Function:app.ts:inverted -> Method:app.ts:First.ok#0',
      'Function:app.ts:mixed -> Function:app.ts:isFirst',
      'Function:app.ts:mixed -> Method:app.ts:Second.ok#0',
      'Function:app.ts:mixed -> Method:app.ts:Second.ok#0',
      'Function:app.ts:reject -> Function:app.ts:isFirst',
      'Function:app.ts:reject -> Method:app.ts:Second.ok#0',
      'Function:app.ts:reject -> Method:app.ts:Second.ok#0',
    ],
    (result) => {
      assertGuardSites(result);
      const sites = [...result.graph.iterRelationshipsByType('CALLS')].filter((edge) =>
        edge.targetId.endsWith('.ok#0'),
      );
      assert.equal(new Set(sites.map((edge) => edge.id)).size, 8);
    },
  );
});

function pendingCalls(count: number, repeat: boolean) {
  return Array.from(
    { length: count },
    (_, i) => `if (${repeat ? 'isFirst' : 'skip' + i}(v)) return; v.run();`,
  ).join('\n');
}

test('guard capture storage grows at most linearly with consecutive exits', () => {
  for (const repeat of [true, false]) {
    const size = (count: number) => {
      const source = `${owners}
export function consume(v: First | Second) { ${pendingCalls(count, repeat)} }`;
      emitTsScopeCaptures(source, 'consume.ts');
      const facts = declarationScope(collectCommonJsModuleKind('consume.ts'))?.receiverGuards;
      assert.ok(facts?.uses);
      return Buffer.byteLength(JSON.stringify(facts));
    };
    const small = size(32);
    const large = size(128);
    assert.ok(
      large <= 5 * small,
      'quadrupling exits grew the guard cache from ' + small + ' to ' + large,
    );
  }
});

test('repeated tests of the same predicate keep the surviving receiver across replay', async () => {
  await assertCachedCalls(
    { 'app.ts': distinctOwners(repeated) },
    [
      'Function:app.ts:consume -> Function:app.ts:isFirst',
      'Function:app.ts:consume -> Method:app.ts:Second.run#0',
    ],
    (result) => assert.equal(assertGuardSites(result).length, 1),
  );
});

test('equivalent grouped predicate arms leave no receiver in the negative branch', async () => {
  await assertCachedCalls(
    { 'app.ts': grouped },
    [
      'Function:app.ts:accept -> Function:app.ts:isFirst',
      'Function:app.ts:accept -> Method:app.ts:First.ok#0',
      'Function:app.ts:accept -> Method:app.ts:First.ok#0',
      'Function:app.ts:inverted -> Function:app.ts:isFirst',
      'Function:app.ts:inverted -> Method:app.ts:First.ok#0',
      'Function:app.ts:inverted -> Method:app.ts:First.ok#0',
      'Function:app.ts:mixed -> Function:app.ts:isFirst',
      'Function:app.ts:reject -> Function:app.ts:isFirst',
    ],
    (result) => {
      const sites = assertGuardSites(result, [
        'app.ts:5:55 TS2339',
        'app.ts:5:67 TS2339',
        'app.ts:7:53 TS2339',
        'app.ts:7:63 TS2339',
      ]);
      assert.equal(new Set(sites.map(({ start }) => start)).size, 4);
    },
  );
});

test('repeating an exhaustive predicate cannot restore an excluded receiver', async () => {
  await assertCachedCalls(
    { 'app.ts': repeated },
    ['Function:app.ts:consume -> Function:app.ts:isFirst'],
    (result) => assert.deepEqual(assertGuardSites(result, ['app.ts:102:4 TS2339']), []),
  );
});

const result = useFixture('excess-guards', {
  'app.ts': `${owners}
${Array.from({ length: 96 }, (_, i) => 'declare function skip' + i + '(v: First | Second): boolean;').join('\n')}
export function consume(v: First | Second) {
  if (isFirst(v)) return;
  ${Array.from({ length: 96 }, (_, i) => 'if (skip' + i + '(v)) return;').join('\n')}
  v.run();
}`,
});

test('a partial guard chain cannot justify choosing the first member', () => {
  const edges = [...result().graph.iterRelationshipsByType('CALLS')];
  assert.ok(edges.some((edge) => edge.targetId === 'Function:app.ts:isFirst'));
  for (const edge of edges) {
    if (edge.targetId.endsWith('.run#0')) {
      assert.equal(edge.targetId, 'Method:app.ts:Second.run#0');
    }
  }
});
