import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  isCallExpression,
  isFunctionLikeDeclaration,
  isIdentifier,
  SyntaxKind,
} from 'typescript/ast';
import { SymbolFlags } from 'typescript/sync';
import { declarationScope } from '../../../../../dist/core/ingestion/languages/typescript/module-kind.js';
import { sourceRangeKey } from '../../../../../dist/core/ingestion/utils/ast-helpers.js';
import type { PublishedFreeCallSite } from '../../../../../dist/core/ingestion/scope-resolution/passes/free-call-fallback.js';
import { loadParseCache, saveParseCache } from '../../../../../dist/storage/parse-cache.js';
import { runtimeParseIdentity } from '../../../bundled-worker.mjs';
import { relationshipSite } from '../../../compare.mjs';
import { compilerReport, sourceRange } from '../../compiler-report.mjs';
import diagnostics from '../../diagnostics.json' with { type: 'json' };
import {
  isConstVariable,
  position,
  relative,
  startOfDeclaration,
} from '../../../native/typescript.mjs';
import { graphDeclaration } from '../../../gitnexus-report.mjs';
import { locatedCalls, publishedFreeCalls } from '../../../native/graph.mjs';
import { comparePublishedCalls } from '../../check.mjs';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { FIXTURES, type PipelineOptions, runPipelineFromRepo } from '../../../support/fixtures.js';

test('validates the original function when an identity wrapper returns it', async () => {
  await assertCachedCalls(
    {
      'app.ts': `function callable(n:number) {}
function wrap<T>(fn:T):T { return fn; }
function overloaded(fn: typeof callable): typeof callable;
function overloaded(fn: typeof callable) { return fn; }
function withReceiver(this:void, v\\u0061l:typeof callable, decoy:typeof callable) { return val; }
function other(n:number) {}
const saved = wrap(callable);
const bound = withReceiver(callable, other);
function invoke() { bound(2); }
const picked = overloaded(callable);
function yes() { saved(1); }
function throughSignature() { picked(3); }
`,
    },
    [
      'File:app.ts -> Function:app.ts:wrap',
      'File:app.ts -> Function:app.ts:overloaded',
      'File:app.ts -> Function:app.ts:withReceiver',
      'Function:app.ts:invoke -> Function:app.ts:callable',
      'Function:app.ts:yes -> Function:app.ts:callable',
      'Function:app.ts:throughSignature -> Function:app.ts:callable',
    ],
    ({ repoPath, graph, usedWorkerPool }) => {
      if (!usedWorkerPool) return;
      const { publishedCalls } = compilerReport(repoPath);
      const selected = publishedCalls.filter(({ target }) => target === 'app.ts#1:0');
      assert.deepEqual(
        selected.map(({ start, end }) => start + '-' + end),
        ['9:20-9:28', '11:17-11:25', '12:30-12:39'],
      );
      comparePublishedCalls(selected, locatedCalls(graph, new Set(['callable'])), []);
    },
  );
});

test('rejects recovery signatures when a saved callback receives invalid arguments', async () => {
  await assertCachedCalls(
    {
      'app.ts': `function callable(n:number) {}
function wrap<T>(fn:T):T { return fn; }
const saved = wrap(callable);
function no() { saved('wrong'); saved(); saved<number>(2); }`,
    },
    ['File:app.ts -> Function:app.ts:wrap'],
    ({ repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool) return;
      const { publishedCalls } = compilerReport(repoPath, [
        'app.ts:4:22 TS2345',
        'app.ts:4:32 TS2554',
        'app.ts:4:47 TS2558',
      ]);
      // The checker reports a recovery signature for all three invalid calls.
      assert.deepEqual(
        publishedCalls.map(({ start, end, target }) => [start, end, target]),
        [
          ['3:14', '3:28', 'app.ts#2:0'],
          ['4:16', '4:30', 'app.ts#1:0'],
          ['4:32', '4:39', 'app.ts#1:0'],
          ['4:41', '4:57', 'app.ts#1:0'],
        ],
      );
    },
  );
});

for (const ext of ['js', 'ts']) {
  test('keeps saved callbacks specific to their wrapper invocation in ' + ext, async () => {
    const file = 'app.' + ext;
    const fn = 'Function:' + file + ':';
    await assertCachedCalls(
      {
        [file]: `function Card() {}
function Other() {}
function choose(first, second) { return second; }
function wrap(fn) { return fn; }
const concise = fn => fn;
const result = concise(Card);
function conciseCall(){ result() }
function shadowArrow(concise){ const f = concise(Other); f() }
function opaque(fn) { return Math.random() ? fn : Other; }
function modified(fn) { return fn; }
function changed(fn) { fn = Other; return fn; }
async function delayed(fn) { return fn; }
const saved = choose(Other, Card);
const copy = wrap(Other);
function invoke() { saved(); copy() }
function inner() { const saved = wrap(Other); saved() }
function shadow(saved) { saved() }
function hidden(Card) { const f = wrap(Card); f() }
function variable() { function input() {} input = Other; const f = wrap(input); f() }
function uncertain() { const f = opaque(Card); f() }
function write() { modified = opaque; }
function replaced() { const f = modified(Card); f() }
function discarded() { const f = changed(Card); f() }
function deferred() { const f = delayed(Card); f() }
function spread(args) { const f = choose(...args,Card); f() }
function grouped(first, second) { return ((/* identity */ second)); }
const arrow = fn => (fn);
function viaBlock() { const f = grouped(Other, Card); f(); }
function viaArrow() { const f = arrow(Other); f(); }
function through() { return (((cb) => ((cb)())))((() => Card())); }
function branch(fn) { return (Math.random() ? fn : Other); }
function dynamic() { const f = branch(Card); f(); }
`,
      },
      [
        'File:' + file + ' -> ' + fn + 'choose',
        'File:' + file + ' -> ' + fn + 'concise',
        fn + 'conciseCall -> ' + fn + 'Card',
        'File:' + file + ' -> ' + fn + 'wrap',
        fn + 'inner -> ' + fn + 'wrap',
        fn + 'hidden -> ' + fn + 'wrap',
        fn + 'variable -> ' + fn + 'wrap',
        fn + 'uncertain -> ' + fn + 'opaque',
        fn + 'replaced -> ' + fn + 'modified',
        fn + 'discarded -> ' + fn + 'changed',
        fn + 'deferred -> ' + fn + 'delayed',
        fn + 'spread -> ' + fn + 'choose',
        fn + 'viaBlock -> ' + fn + 'grouped',
        fn + 'viaBlock -> ' + fn + 'Card',
        fn + 'viaArrow -> ' + fn + 'arrow',
        fn + 'viaArrow -> ' + fn + 'Other',
        fn + 'through -> ' + fn + 'through.fn@29:30',
        fn + 'through.fn@29:30 -> ' + fn + 'through.fn@29:50',
        fn + 'through.fn@29:50 -> ' + fn + 'Card',
        fn + 'dynamic -> ' + fn + 'branch',
        fn + 'invoke -> ' + fn + 'Card',
        fn + 'invoke -> ' + fn + 'Other',
        fn + 'inner -> ' + fn + 'Other',
      ],
    );
  });

  test(
    'invokes the returned closure without mistaking a wrapper argument for its declaration in ' +
      ext,
    async () => {
      const file = 'input.' + ext;
      const fn = 'Function:' + file + ':';
      await assertCachedCalls(
        {
          [file]: `function make(first,second){return ()=>{ first(); second(); }}
function left(){}
function right(){}
const pair = make(() => left(), () => right());
function invoke() { pair(); }
function reuse() { const copy=pair; copy() }
function shadow(pair) { pair() }
function sibling() { const pair = () => left(); pair() }
function uncalled() { const hidden = make(() => right(), () => left()); }
`,
        },
        [
          'File:' + file + ' -> ' + fn + 'make',
          fn + 'invoke -> ' + fn + 'make.fn@0:35',
          fn + 'invoke -> ' + fn + 'pair',
          fn + 'pair -> ' + fn + 'left',
          fn + 'pair -> ' + fn + 'right',
          fn + 'reuse -> ' + fn + 'make.fn@0:35',
          fn + 'reuse -> ' + fn + 'pair',
          fn + 'sibling -> ' + fn + 'sibling.pair@7:21',
          fn + 'sibling.pair@7:21 -> ' + fn + 'left',
          fn + 'uncalled -> ' + fn + 'make',
          fn + 'uncalled.hidden@8:22 -> ' + fn + 'left',
          fn + 'uncalled.hidden@8:22 -> ' + fn + 'right',
        ],
      );
    },
  );

  test('keeps component wrapper comparators out of the component in ' + ext, async () => {
    const file = 'app.' + ext;
    const fn = 'Function:' + file + ':';
    await assertCachedCalls(
      {
        [file]: `function decoy(n) { return n; }
function run() { return 1; }
function memo(component, eq) { return component; }
function Card() { return run(); }
function forwardRef(render) { return render; }
function decorate(fn) { return fn; }
function withTimeout(ms, fn) { return fn; }
export const F = memo(/* component */ Card, (a, b) => decoy(a));
export const G = (memo(Card, (a, b) => decoy(a)));
export const H = memo(() => run(), function cmp(a, b) { return decoy(a); });
const handlers = {
  select: memo(Card, () => decoy(0)),
  other: memo(() => Card(), () => decoy(1)),
  nested: memo(forwardRef(() => run()), () => decoy(2)),
  compare: memo(Card, forwardRef(() => decoy(3))),
  inner: decorate(memo(Card, () => decoy(4))),
  valid: decorate(memo(() => run(), () => decoy(5))),
  mixed: memo(function pick() { return Card(); }, () => decoy(6)),
  options: withTimeout(10, () => run()),
};
export function app() {
  return F() + G() + H() + handlers.select() + handlers.other() + handlers.nested()
    + handlers.valid() + handlers.mixed() + handlers.options();
}`,
      },
      [
        fn + 'Card -> ' + fn + 'run',
        'File:' + file + ' -> ' + fn + 'memo',
        'File:' + file + ' -> ' + fn + 'decoy',
        fn + 'H -> ' + fn + 'run',
        fn + 'handlers.other -> ' + fn + 'Card',
        // F and G return Card. Each call has its own source range.
        fn + 'app -> ' + fn + 'Card',
        fn + 'app -> ' + fn + 'Card',
        fn + 'app -> ' + fn + 'H',
        fn + 'app -> ' + fn + 'handlers.other',
        fn + 'app -> Property:' + file + ':handlers.select',
        fn + 'app -> ' + fn + 'handlers.nested',
        fn + 'handlers.nested -> ' + fn + 'run',
        'File:' + file + ' -> ' + fn + 'forwardRef',
        'File:' + file + ' -> ' + fn + 'decorate',
        'File:' + file + ' -> ' + fn + 'withTimeout',
        fn + 'app -> ' + fn + 'handlers.valid',
        fn + 'app -> ' + fn + 'handlers.mixed',
        fn + 'app -> ' + fn + 'handlers.options',
        fn + 'handlers.valid -> ' + fn + 'run',
        fn + 'handlers.mixed -> ' + fn + 'Card',
        fn + 'handlers.options -> ' + fn + 'run',
      ],
      ({ graph }) => {
        for (const name of ['F', 'G', 'handlers.select', 'handlers.compare', 'handlers.inner']) {
          assert.equal(
            graph.nodes.some((node) => node.id === fn + name),
            false,
            name,
          );
        }
      },
    );
  });
}

// TypeScript identifies the lexical body even when a file or a wrapper
// owns the public graph edge. Check both observations on each pass.
const callbackOwners: Record<string, Record<string, string>> = {
  'typescript-hof-callbacks': {
    'src/promise-ctor.ts@9:14': '8:22',
    'src/promise-map.ts@8:35': '8:28',
  },
  'typescript-hoc-wrapped': {
    'src/array-method-fp.ts@16:6': '15:43',
    'src/array-method-fp.ts@19:57': '19:44',
    'src/array-method-fp.ts@22:2': '21:43',
    'src/negative-bare-call.ts@28:4': '27:22',
    'src/nested.tsx@57:4': '56:40',
    'src/block-callables.ts@32:17': '32:9',
    'src/block-callables.ts@32:26': '32:9',
    'src/block-callables.ts@37:29': '37:23',
    'src/block-callables.ts@37:43': '37:37',
    'src/block-callables.ts@41:29': '41:23',
    'src/block-callables.ts@41:52': '41:38',
    'src/block-callables.ts@44:31': '44:25',
    'src/block-callables.ts@44:45': '44:39',
  },
};

type CallSpan = { file: string; start: string; end: string };

function spanKey({ file, start, end }: CallSpan) {
  return file + '@' + start + '-' + end;
}

// The checker selects a signature. Independently resolve the names behind
// conditional arms and the shared binding of sibling callback bodies.
function compilerCallbackEvidence(root: string, project: string) {
  const targets = new Map<string, string[]>();
  const names = new Map<string, string>();
  const report = compilerReport(root, diagnostics['lang-resolution/' + project], false, {
    onSourceFile(source, checker, context) {
      function declaration(name) {
        const symbol = checker.getSymbolAtLocation(name);
        const original =
          symbol?.flags === SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
        return original?.valueDeclaration?.resolve(context);
      }
      function identity(node) {
        const file = node.getSourceFile();
        return relative(root, file) + '#' + position(file, startOfDeclaration(node));
      }
      function observe(call) {
        const binding = declaration(call.expression);
        if (!isConstVariable(binding)) return;
        const init = binding.initializer;
        const id = spanKey(sourceRange(root, call));
        if (init?.kind === SyntaxKind.ConditionalExpression) {
          const arms = [init.whenTrue, init.whenFalse];
          if (arms.every(isIdentifier)) targets.set(id, arms.map(declaration).map(identity));
          return;
        }
        if (
          init?.kind !== SyntaxKind.CallExpression ||
          init.arguments.length < 2 ||
          !init.arguments.every(isFunctionLikeDeclaration)
        )
          return;
        const name = sourceRange(root, binding.name);
        for (const body of init.arguments) names.set(identity(body), name.start + '-' + name.end);
        // One named wrapper owns the sibling bodies. Its invocation also
        // reaches the implementation returned by the factory.
        const result = checker.getResolvedSignature(call)?.declaration?.resolve(context);
        assert.ok(result?.body, id);
        targets.set(id, [identity(init.arguments[0]), identity(result)]);
      }
      function visit(node) {
        if (isCallExpression(node) && isIdentifier(node.expression)) observe(node);
        node.forEachChild(visit);
      }
      visit(source);
    },
  });
  for (const property of report.CALLABLE_PROPERTIES.sites) {
    const shorthand = report.FUNCTION_VALUES.sites.find(
      (site) => site.file + '#' + site.start === property.target,
    );
    if (shorthand) targets.set(spanKey(property), [property.target, shorthand.target]);
  }
  return { calls: report.publishedCalls, targets, names };
}

function callbackLexicalSites(
  { parsedFiles, indexes }: Parameters<NonNullable<PipelineOptions['onScopeResolved']>>[0],
  owners: Map<string, string[]>,
  lexical: Map<string, string[]>,
) {
  for (const file of parsedFiles) {
    const uses = declarationScope(file.captureSideChannel)?.returnedCallables?.calls;
    file.referenceSites.forEach((site) => {
      if (site.kind !== 'call') return;
      let scope = indexes.scopeTree.getScope(site.inScope);
      while (scope?.parent && scope.kind !== 'Function')
        scope = indexes.scopeTree.getScope(scope.parent);
      assert.ok(scope);
      const caller =
        scope.kind === 'Function'
          ? file.filePath + '#' + scope.range.startLine + ':' + scope.range.startCol
          : file.filePath;
      // A factory and the invocation of its result start at the same token.
      // Both spans must independently identify the lexical caller.
      const call = sourceRangeKey(site.atRange);
      const use = uses?.[call];
      const spans = use && typeof use === 'object' ? [call, sourceRangeKey(use)] : [call];
      for (const span of spans) {
        const id = file.filePath + '@' + span;
        lexical.set(id, [...(lexical.get(id) ?? []), caller]);
      }
      if (site.callForm !== 'free' || scope.kind !== 'Function') return;
      const key = file.filePath + '@' + site.atRange.startLine + ':' + site.atRange.startCol;
      const { startLine, startCol } = scope.range;
      owners.set(key, [...(owners.get(key) ?? []), startLine + ':' + startCol]);
    });
  }
}

function verifyCallbackOwnership(
  compiler: ReturnType<typeof compilerCallbackEvidence>,
  lexical: Map<string, string[]>,
  names: Map<string, string[]>,
  sites: (CallSpan & { target: string })[],
) {
  assert.ok(compiler.calls.length);
  for (const site of compiler.calls)
    assert.deepEqual(lexical.get(spanKey(site)), [site.caller], spanKey(site));
  for (const [id, name] of compiler.names) assert.deepEqual(names.get(id), [name], id);
  const linked = new Map<string, string[]>();
  for (const site of sites) {
    const key = spanKey(site);
    linked.set(key, [...(linked.get(key) ?? []), site.target]);
  }
  const multiple = [...linked].filter(([, list]) => list.length > 1);
  assert.equal(multiple.length, compiler.targets.size);
  for (const [key, targets] of multiple)
    assert.deepEqual(targets.sort(), [...(compiler.targets.get(key) ?? [])].sort(), key);
}

function captureFunctionNames(names: Map<string, string[]>): PipelineOptions['onScopeResolved'] {
  return ({ parsedFiles }) => {
    for (const file of parsedFiles) {
      for (const def of file.localDefs) {
        const { declarationRange: body, nameRange: key } = def;
        if (def.type !== 'Function' || !body || !key) continue;
        const id = `${def.filePath}#${body.startLine}:${body.startCol}`;
        const span = `${key.startLine}:${key.startCol}-${key.endLine}:${key.endCol}`;
        names.set(id, [...(names.get(id) ?? []), span]);
      }
    }
  };
}

// These fixtures have two contracts. The compiler reports a selected signature.
// GitNexus publishes possible executable declarations under named graph owners.
// Keep all call ranges, including repeated calls aggregated into one graph edge.
async function expectCallbackSites(
  project: string,
  expected: string[],
  named?: { name: string; anchors: string[] },
) {
  const root = path.join(FIXTURES, project);
  const compiler = compilerCallbackEvidence(root, project);
  const storage = await mkdtemp(path.join(tmpdir(), 'gitnexus-callbacks-'));
  try {
    const identity = await runtimeParseIdentity();
    let published: string[] | undefined;
    for (const replay of [false, true]) {
      const parseCache = await loadParseCache(storage, identity, storage);
      const free: PublishedFreeCallSite[] = [];
      const names = new Map<string, string[]>();
      const owners = new Map<string, string[]>();
      const lexical = new Map<string, string[]>();
      const captureNames = captureFunctionNames(names);
      const result = await runPipelineFromRepo(root, () => {}, {
        workerPoolSize: 1,
        parseCache,
        onScopeResolved(data) {
          captureNames(data);
          callbackLexicalSites(data, owners, lexical);
        },
        onFreeCallSite(site) {
          free.push(site);
        },
      });
      assert.equal(result.usedWorkerPool, !replay);
      assert.deepEqual(result.scopeExtractionFailures, []);
      if (replay) assert.equal(result.parseCacheHitFileCount, result.totalFileCount);
      for (const [site, owner] of Object.entries(callbackOwners[project] ?? {}))
        assert.deepEqual(owners.get(site), [owner], site);
      const { graph } = result;
      if (named) {
        const anchors = graph.nodes
          .filter((node) => node.properties.name === named.name)
          .map((node) => {
            assert.equal(node.label, 'Function', node.id);
            const id = graphDeclaration(node);
            const keys = names.get(id) ?? [];
            assert.equal(keys.length, 1, id);
            return `${id} @${keys[0]}`;
          });
        assert.deepEqual(anchors.sort(), named.anchors);
      }
      const sites = publishedFreeCalls(graph, free, graphDeclaration);
      const aggregate = new Set(
        free.map(({ callerId, targetId }) => 'rel:CALLS:' + callerId + '->' + targetId),
      );
      const ids: string[] = [];
      for (const edge of graph.iterRelationshipsByType('CALLS')) {
        ids.push(edge.id);
        if (aggregate.delete(edge.id)) continue;
        const owner = graph.getNode(edge.sourceId);
        const site = relationshipSite('CALLS', edge, owner.properties.filePath);
        assert.ok(site, 'Missing source range on ' + edge.id);
        sites.push({
          ...site,
          caller: graphDeclaration(owner),
          target: graphDeclaration(graph.getNode(edge.targetId)),
        });
      }
      assert.equal(aggregate.size, 0);
      verifyCallbackOwnership(compiler, lexical, names, sites);
      const calls = sites.map(({ file, caller, start, end, target }) => {
        assert.equal(file, caller.split('#')[0]);
        return `${caller} @${start}-${end} -> ${target}`;
      });
      assert.deepEqual(calls.sort(), [...expected].sort());
      if (replay) assert.deepEqual(ids.sort(), published);
      else {
        published = ids.sort();
        await saveParseCache(storage, parseCache);
      }
    }
  } finally {
    await rm(storage, { recursive: true, force: true });
  }
}

test('conditional call sites preserve every supported branch and exclude comparison operands', async () => {
  // Both arms of the conditional can execute. The left operand of && cannot.
  await expectCallbackSites('typescript-callable-alternatives', [
    'index.ts#16:7 @18:8-18:16 -> sweep/index.ts#2:7',
    'index.ts#21:7 @23:8-23:18 -> sweep/index.ts#1:7',
    'index.ts#26:7 @28:8-28:16 -> sweep/index.ts#3:7',
    'index.ts#31:7 @33:8-33:16 -> sweep/index.ts#4:7',
    'index.ts#31:7 @33:8-33:16 -> sweep/index.ts#5:7',
    'index.ts#36:7 @38:8-38:16 -> sweep/index.ts#6:7',
    'index.ts#41:7 @43:8-43:16 -> sweep/index.ts#7:7',
    'index.ts#46:7 @48:8-48:16 -> sweep/index.ts#8:7',
    'index.ts#53:7 @55:8-55:16 -> sweep/index.ts#10:7',
    'worker.ts#6:2 @8:10-8:20 -> sweep/index.ts#1:7',
  ]);
});

test('callback ownership follows the named function and keeps adjacent actions separate', async () => {
  // Anonymous Promise callbacks belong to the outer function. The named queryFn
  // and actions own their calls. A function type alone provides no implementation.
  await expectCallbackSites('typescript-hof-callbacks', [
    'src/control.ts#6:22 @6:45-6:57 -> src/helpers.ts#6:25',
    'src/promise-ctor.ts#7:20 @9:14-9:26 -> src/helpers.ts#6:25',
    'src/promise-map.ts#7:22 @8:35-8:47 -> src/helpers.ts#6:25',
    'src/query-hook.ts#7:24 @8:9-8:23 -> src/query-hook.ts#16:13',
    'src/query-hook.ts#14:26 @15:2-18:4 -> src/query-hook.ts#7:24',
    'src/query-hook.ts#16:13 @16:19-16:30 -> src/helpers.ts#4:25',
    'src/store.ts @39:24-39:41 -> src/store.ts#12:22',
    'src/store.ts @39:24-46:1 -> src/store.ts#13:9',
    'src/store.ts @40:2-45:3 -> src/store.ts#22:24',
    'src/store.ts @41:4-44:7 -> src/store.ts#20:23',
    'src/multi-action-store.ts @38:35-38:56 -> src/store.ts#12:22',
    'src/multi-action-store.ts @38:35-53:1 -> src/store.ts#13:9',
    'src/multi-action-store.ts @39:2-52:5 -> src/store.ts#20:23',
    'src/multi-action-store.ts#41:13 @42:6-42:15 -> src/multi-action-store.ts#34:19',
    'src/multi-action-store.ts#45:16 @46:6-46:15 -> src/multi-action-store.ts#35:19',
    'src/multi-action-store.ts#49:15 @50:6-50:11 -> src/multi-action-store.ts#36:19',
  ]);
});

test('wrapped call sites preserve lexical bindings and group sibling callbacks by initializer', async () => {
  const calls = [
    // Array callbacks keep their enclosing file. Their result variables are data.
    'src/array-method-fp.ts @16:6-16:25 -> src/helpers.ts#7:23',
    'src/array-method-fp.ts @19:57-19:76 -> src/helpers.ts#7:23',
    'src/array-method-fp.ts @22:2-22:21 -> src/helpers.ts#7:23',
    'src/block-callables.ts @8:21-8:39 -> src/block-callables.ts#4:0',
    'src/block-callables.ts#8:26 @8:32-8:38 -> src/block-callables.ts#2:0',
    'src/block-callables.ts @9:2-9:14 -> src/block-callables.ts#8:26',
    // The shorthand property and the function it refers to have separate declarations.
    'src/block-callables.ts @11:21-11:60 -> src/block-callables.ts#5:19',
    'src/block-callables.ts @11:21-11:60 -> src/block-callables.ts#4:0',
    'src/block-callables.ts#11:35 @11:49-11:56 -> src/block-callables.ts#3:0',
    'src/block-callables.ts @12:2-12:14 -> src/block-callables.ts#11:35',
    'src/block-callables.ts @15:19-15:37 -> src/block-callables.ts#4:0',
    'src/block-callables.ts#15:24 @15:30-15:36 -> src/block-callables.ts#2:0',
    'src/block-callables.ts#17:21 @17:27-17:34 -> src/block-callables.ts#3:0',
    'src/block-callables.ts @18:2-18:14 -> src/block-callables.ts#17:21',
    'src/block-callables.ts @20:0-20:12 -> src/block-callables.ts#15:24',
    'src/block-callables.ts @23:21-23:39 -> src/block-callables.ts#4:0',
    'src/block-callables.ts#23:26 @23:32-23:38 -> src/block-callables.ts#2:0',
    'src/block-callables.ts @24:2-24:14 -> src/block-callables.ts#23:26',
    // The saved wrapper and the closure returned by both() have distinct
    // identities. Preserve the calls to both at each invocation span.
    'src/block-callables.ts @37:18-37:55 -> src/block-callables.ts#31:0',
    'src/block-callables.ts#37:23 @37:29-37:35 -> src/block-callables.ts#2:0',
    'src/block-callables.ts#37:23 @37:43-37:54 -> src/block-callables.ts#34:0',
    'src/block-callables.ts @38:2-38:11 -> src/block-callables.ts#37:23',
    'src/block-callables.ts @38:2-38:11 -> src/block-callables.ts#32:9',
    'src/block-callables.ts @41:18-41:68 -> src/block-callables.ts#31:0',
    'src/block-callables.ts#41:23 @41:29-41:36 -> src/block-callables.ts#3:0',
    'src/block-callables.ts#41:23 @41:52-41:64 -> src/block-callables.ts#35:0',
    'src/block-callables.ts @42:2-42:11 -> src/block-callables.ts#41:23',
    'src/block-callables.ts @42:2-42:11 -> src/block-callables.ts#32:9',
    'src/block-callables.ts @44:20-44:53 -> src/block-callables.ts#31:0',
    'src/block-callables.ts#44:25 @44:31-44:37 -> src/block-callables.ts#2:0',
    'src/block-callables.ts#44:25 @44:45-44:52 -> src/block-callables.ts#3:0',
    'src/block-callables.ts @45:0-45:13 -> src/block-callables.ts#44:25',
    'src/block-callables.ts @45:0-45:13 -> src/block-callables.ts#32:9',
    'src/debounce.ts @9:31-11:7 -> src/debounce.ts#7:17',
    'src/debounce.ts#9:40 @10:2-10:23 -> src/helpers.ts#7:23',
    'src/export-default-hoc.ts @15:15-18:2 -> src/export-default-hoc.ts#13:27',
    'src/export-default-hoc.ts#15:34 @16:2-16:12 -> src/helpers.ts#7:23',
    'src/export-default-hoc.ts#15:34 @17:2-17:17 -> src/helpers.ts#5:22',
    // A directly assigned arrow owns its key. Callable claims outrank Property.
    'src/forward-ref.tsx @23:22-29:1 -> src/forward-ref.tsx#15:14',
    'src/forward-ref.tsx#24:2 @25:16-25:64 -> src/helpers.ts#9:18',
    'src/forward-ref.tsx#24:2 @26:4-26:15 -> src/helpers.ts#5:22',
    'src/memo.tsx @14:20-19:2 -> src/memo.tsx#7:13',
    'src/memo.tsx#14:36 @15:14-15:41 -> src/helpers.ts#9:18',
    'src/memo.tsx#14:36 @16:2-16:15 -> src/helpers.ts#5:22',
    'src/memo.tsx#14:36 @17:2-17:13 -> src/helpers.ts#5:22',
    'src/negative-bare-call.ts @16:0-18:6 -> src/negative-bare-call.ts#12:20',
    'src/negative-bare-call.ts#16:12 @17:2-17:12 -> src/helpers.ts#7:23',
    'src/negative-bare-call.ts @20:0-22:2 -> src/negative-bare-call.ts#13:13',
    'src/negative-bare-call.ts#20:20 @21:2-21:12 -> src/helpers.ts#7:23',
    'src/negative-bare-call.ts @26:0-30:1 -> src/negative-bare-call.ts#25:13',
    'src/negative-bare-call.ts @27:2-29:4 -> src/negative-bare-call.ts#13:13',
    'src/negative-bare-call.ts @28:4-28:14 -> src/helpers.ts#7:23',
    'src/nested.tsx @55:23-60:1 -> src/nested.tsx#48:13',
    'src/nested.tsx @56:2-59:4 -> src/nested.tsx#49:19',
    'src/nested.tsx @57:4-57:17 -> src/helpers.ts#5:22',
    'src/observer.tsx @13:20-16:2 -> src/observer.tsx#7:17',
    'src/observer.tsx#13:40 @14:2-14:15 -> src/helpers.ts#5:22',
    'src/use-callback.ts @9:27-12:6 -> src/use-callback.ts#7:20',
    'src/use-callback.ts#9:39 @10:12-10:22 -> src/helpers.ts#7:23',
    'src/use-callback.ts#9:39 @11:2-11:8 -> src/helpers.ts#11:19',
    'src/use-callback.ts @14:28-16:6 -> src/use-callback.ts#7:20',
    'src/use-callback.ts#14:40 @15:2-15:16 -> src/helpers.ts#7:23',
    'src/use-memo.ts @10:24-12:6 -> src/use-memo.ts#8:16',
    'src/use-memo.ts#10:32 @11:9-11:20 -> src/helpers.ts#7:23',
  ];
  // The object key and the same-named local each name one distinct arrow.
  // A duplicate Property or swapped name ranges must fail on either pass.
  await expectCallbackSites('typescript-hoc-wrapped', calls, {
    name: 'forwardRef',
    anchors: ['src/forward-ref.tsx#15:14 @15:2-15:12', 'src/nested.tsx#49:19 @49:6-49:16'],
  });
});
