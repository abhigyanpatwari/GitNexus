import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getProviderForFile } from '../../../../../dist/core/ingestion/languages/index.js';
import { extractParsedFile } from '../../../../../dist/core/ingestion/scope-extractor-bridge.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';

for (const file of ['app.js', 'app.ts', 'app.tsx']) {
  test(
    'isolates directly read object properties from unrelated registrations in ' + file,
    async () => {
      const library =
        'export function expected() {} export function leak() {} export function run() {}';
      const caller = 'Function:' + file + ':';
      const cast = file.endsWith('.js') ? '' : ' as const';
      await assertCachedCalls(
        {
          'library.js': library,
          'decoy.js': library,
          [file]: `import {expected, leak, run} from "./library.js";
function read(arg={value:expected,run:expected}) { arg.value(); arg.run() }
export function keep() { const saved = ({ nest: { escaped: expected } }).nest; saved.escaped() }
export function getter() {
  const saved = ({
    nest: { deferred: expected },
    unused: { run: leak },
    get another() { return { ref: this.nest } }
  }).another.ref;
  saved.deferred();
}
export function direct() {
  const saved = ({ directRun: expected, get self() { return this } }).self;
  saved.directRun();
}
export function nested() {
  const saved = ({ nest: { nestedRun: expected, get self() { return (() => this)() } } }).nest.self;
  saved.nestedRun();
}
export function escaped() {
  const saved = ({ nest: { assigned: expected, get self() { return this } } }).nest.self;
  saved.assigned();
}
export function decoy(receiver${file.endsWith('.js') ? '' : ': any'}) {
  receiver.directRun();
  receiver.assigned();
  receiver.escaped();
}
export function dynamic() {
  const key = Math.random() ? 'inner' : 'outer';
  ({inner: {run: leak}, outer: {run: expected}})[key].run();
}
export function select() {
  read();
  const a=({value:leak}).value;
  const b=(({value:leak}${cast}))["value"];
  const c=({run}).run;
  const d = ({ nest: { run: leak } }).nest.run;
  const e = ({ nest: { another: { value: run } } })["nest"].another.value;
  const f = ({ unused: { run: leak }, selected: 0 }).selected;
  const g = ({ unused: { run: leak }, get selected() { return 0 } }).selected;
  return [a,b,c,d,e,f,g]
}`,
        },
        [
          caller + 'getter -> Function:library.js:expected',
          caller + 'keep -> Function:library.js:expected',
          caller + 'direct -> Function:library.js:expected',
          caller + 'nested -> Function:library.js:expected',
          caller + 'escaped -> Function:library.js:expected',
          `Method:${file}:nested.self@16:48#0 -> ${caller}nested.self@16:48.fn@16:69`,
          caller + 'select -> ' + caller + 'read',
          caller + 'read -> Function:library.js:expected',
          caller + 'read -> Function:library.js:expected',
        ],
        ({ graph }) => {
          assert.deepEqual(
            Array.from(graph.iterRelationshipsByType('USES'), (edge) => [
              edge.sourceId,
              edge.targetId,
            ]).sort(),
            [
              [caller + 'direct', 'Function:library.js:expected'],
              [caller + 'dynamic', 'Function:library.js:expected'],
              [caller + 'dynamic', 'Function:library.js:leak'],
              [caller + 'escaped', 'Function:library.js:expected'],
              [caller + 'getter', 'Function:library.js:expected'],
              [caller + 'getter', 'Function:library.js:leak'],
              [caller + 'keep', 'Function:library.js:expected'],
              [caller + 'nested', 'Function:library.js:expected'],
              [caller + 'read', 'Function:library.js:expected'],
              [caller + 'read', 'Function:library.js:expected'],
              [caller + 'select', 'Function:library.js:leak'],
              [caller + 'select', 'Function:library.js:leak'],
              [caller + 'select', 'Function:library.js:leak'],
              [caller + 'select', 'Function:library.js:leak'],
              [caller + 'select', 'Function:library.js:leak'],
              [caller + 'select', 'Function:library.js:run'],
              [caller + 'select', 'Function:library.js:run'],
            ],
          );
        },
      );
    },
  );

  test('publishes one read per wrapped callback without a dispatch key in ' + file, () => {
    const values = [
      '({ run: ((selected)) }).run()',
      '({ "run": (selected) }).run()',
      "({ ['run']: (selected) }).run()",
      '({ 0: selected })[0]()',
      '({ [-1]: ((selected)) })[-1]()',
      '({ [Symbol.iterator]: (selected) })[Symbol.iterator]()',
    ];
    if (file !== 'app.js')
      values.push('({run: selected!}).run()', '({ run: (selected as () => void) }).run()');
    const lines = ['function selected() {}', ...values.map((x) => x + ';')];
    const provider = getProviderForFile(file);
    assert.ok(provider);
    const parsed = extractParsedFile(provider, lines.join('\n'), file);
    provider.collectCaptureSideChannel?.(file);
    assert.ok(parsed);
    const reads = parsed.referenceSites.filter(
      (s) => s.kind === 'value-ref' && s.name === 'selected',
    );
    assert.deepEqual(
      reads.map((s) => [s.atRange.startLine, s.atRange.startCol, s.atRange.endCol]).sort(),
      values.map((text, i) => [i + 2, text.indexOf('selected'), text.indexOf('selected') + 8]),
    );
  });

  test('retains each literal value read after a conditional write in ' + file, async () => {
    const lines = [
      'function first() {} function second() {}',
      'export function hidden(flag = false) {',
      '  let selected = first;',
      '  if (flag) selected = second;',
      '  ({run:selected}).run();',
      '  ({run:(selected)}).run();',
      '  ({"run":selected})["run"]();',
      '}',
    ];
    const source = lines.join('\n');
    const provider = getProviderForFile(file);
    assert.ok(provider);
    const parsed = extractParsedFile(provider, source, file);
    provider.collectCaptureSideChannel?.(file);
    assert.ok(parsed);
    assert.deepEqual(
      parsed.referenceSites
        .filter((site) => site.kind === 'value-ref' && site.name === 'selected')
        .map(({ atRange }) => [atRange.startLine, atRange.startCol, atRange.endCol])
        .sort(),
      lines.slice(4, 7).map((line, index) => {
        const col = line.indexOf('selected');
        return [index + 5, col, col + 'selected'.length];
      }),
    );
    await assertCachedCalls({ [file]: source }, []);
  });
}

test('checks the declared signature at an installed function’s original call site', async () => {
  await assertCachedCalls(
    {
      'app.ts': `function f(n: number) { return n; }
function use<T extends number>(n:T) { return n; }
export function plain(){ ({ value:f }).value(3); }
export function absent(){ ({ value:f }).value(); }
export function extra(){ ({ value:f }).value(1,2); }
export function wrong(){ ({ value:f }).value('bad'); }
export function invalidType(){ ({value:f}).value<number>(3); }
export function invalidGeneric(){ ({value:use}).value('x'); }
export function correctGeneric(){ ({value:use}).value(2); }
export function direct1(){ f(); }
export function direct2(){ f('wrong'); }
export function direct3(){ f(2); }
export function nested(){ ({child: { f }}).child.f(); }
`,
      'decoy.ts': 'export function f(n?: unknown) {} export function use(n: string) {}',
    },
    [
      'Function:app.ts:plain -> Function:app.ts:f',
      'Function:app.ts:correctGeneric -> Function:app.ts:use',
      'Function:app.ts:direct3 -> Function:app.ts:f',
    ],
  );
});
