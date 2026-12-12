import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, before, it } from 'node:test';
import { compareCodeUnits } from '../../compare.mjs';
import { runPipelineFromRepo } from '../../../../dist/core/ingestion/pipeline.js';
import { emitGoScopeCaptures } from '../../../../dist/core/ingestion/languages/go/captures.js';
import { collectGoConstantCaptures } from '../../../../dist/core/ingestion/languages/go/constant-captures.js';
import { goDerivedConstant } from '../../../../dist/core/ingestion/languages/go/constant-bindings.js';
import { getRelationships } from '../../../../test/helpers/resolution-graph.js';
import { analyzeFixture, type PipelineResult } from '../fixture.js';

function callsFrom(result: PipelineResult, caller: string) {
  return getRelationships(result, 'CALLS').filter((edge) => edge.source === caller);
}

it('preserves package constant evidence and distinguishes imported conversions from calls', async () => {
  const root = path.resolve(
    import.meta.dirname,
    '../../../../test/fixtures/compiler-conformance/go-constant-initializers',
  );
  let observed = false;
  const rejectedConstants: string[] = [];
  const result = await runPipelineFromRepo(root, () => {}, {
    onScopeResolved({ parsedFiles, indexes }) {
      for (const file of parsedFiles) {
        const source = readFileSync(path.join(root, file.filePath), 'utf8');
        const captures = emitGoScopeCaptures(source, file.filePath);
        const facts = collectGoConstantCaptures(file.filePath);
        assert.deepEqual(facts, file.captureSideChannel, file.filePath);
        if (file.filePath === 'measure/levels.go') {
          assert.ok(facts);
          const grouped = facts.constants.find(({ name }) => name === 'WithBlank');
          assert.deepEqual(grouped?.initializer, { kind: 'alias', name: 'Negative' });
          assert.ok(!facts.constants.some(({ name }) => name === '_'));
        }
        if (file.filePath.startsWith('zrejected/')) {
          for (const def of file.localDefs.filter((def) => def.type === 'Const')) {
            assert.equal(goDerivedConstant(indexes, def), undefined, def.nodeId);
            rejectedConstants.push(def.qualifiedName);
          }
        }
        if (file.filePath === 'zrejected/levels.go') {
          const bindings = captures.filter(
            (match) => match['@type-binding.member-access'] || match['@type-binding.make'],
          );
          assert.deepEqual(
            bindings.map((match) => match['@type-binding.name'].text),
            ['x'],
          );
        }
        if (file.filePath !== 'use/levels.go') continue;
        const generic = file.referenceSites.filter(
          (site) => site.callForm === 'member' && ['Box', 'Identity'].includes(site.name),
        );
        assert.deepEqual(
          generic.map((site) => [site.explicitReceiver?.name, site.name, site.kind, site.arity]),
          [
            ['unit', 'Box', 'type-reference', 1],
            ['unit', 'Identity', 'call', 1],
          ],
        );
        const selected = file.referenceSites.filter(
          (site) => site.name === 'Level' && site.callForm === 'member' && site.arity === 1,
        );
        assert.deepEqual(
          selected.map((site) => [site.explicitReceiver?.name, site.kind]),
          [
            ['unit', 'type-reference'],
            ['unit', 'type-reference'],
            ['relay', 'call'],
          ],
        );
        const constructor = captures.find(
          (match) =>
            match['@type-binding.constructor'] && match['@type-binding.name']?.text === 'boxed',
        );
        assert.equal(constructor?.['@type-binding.type']?.text, 'unit.Box');
        assert.ok(
          !captures.some(
            (match) =>
              match['@type-binding.member-access'] && match['@type-binding.name']?.text === 'item',
          ),
        );
        observed = true;
      }
    },
  });
  assert.ok(result.usedWorkerPool && observed);
  const orderedConstants = [...rejectedConstants];
  orderedConstants.sort(compareCodeUnits);
  assert.deepEqual(orderedConstants, [
    'Duplicate',
    'Duplicate',
    'Hidden',
    'Left',
    'Missing',
    'TooLow',
  ]);
});

it('records a type ambiguity for redeclared conversion types and retains a real function call', async () => {
  const result = await analyzeFixture('compiler-conformance/go-conversion-operands');
  const refusals = result.resolutionOutcomes.flatMap((outcome) =>
    outcome.kind === 'suppressed' &&
    outcome.reason === 'type-reference-ambiguous' &&
    outcome.name === 'Status'
      ? [[outcome.filePath, outcome.candidateIds.length]]
      : [],
  );
  refusals.sort(([left], [right]) => compareCodeUnits(left, right));
  assert.deepEqual(refusals, [
    ['rejected/redeclarations.go', 2],
    ['rejected/redeclared/first.go', 2],
  ]);
  const callers = new Set(['Bare', 'QualifiedRedeclaration']);
  const guessed = getRelationships(result, 'USES').filter(
    (edge) => callers.has(edge.source) && edge.target === 'Status',
  );
  assert.deepEqual(guessed, []);
  assert.deepEqual(
    callsFrom(result, 'CallFunction').map((edge) => edge.target),
    ['Choice'],
  );
});

describe('Go test-package visibility across all resolution confidence tiers', () => {
  let result: PipelineResult;
  before(async () => {
    result = await analyzeFixture('compiler-conformance/go-external-test-visibility');
  });
  for (const caller of ['CallQualifiedFromExternalTest', 'CallBareFromInternalTest']) {
    it(`${caller} resolves without global-name fallback`, () => {
      const edges = callsFrom(result, caller);
      assert.equal(edges.length, 1);
      assert.notEqual(edges[0].rel.reason, 'global-name-fallback');
    });
  }
  for (const caller of ['UsesTestHelper', 'CallBareFromExternalTest']) {
    it(`${caller} has neither a package-sibling edge nor a heuristic edge`, () => {
      assert.deepEqual(callsFrom(result, caller), []);
    });
  }
});

describe('Go namespace visibility', () => {
  let result: PipelineResult;
  before(async () => {
    result = await analyzeFixture('compiler-conformance/go-namespace-visibility');
  });
  it('uses the import binding for an exported qualified function', () => {
    assert.deepEqual(
      callsFrom(result, 'CallUpper').map((edge) => edge.rel.reason),
      ['import-resolved'],
    );
  });
  for (const caller of [
    'CallLower',
    'AliasLower',
    'TestExtLower',
    'MakeLower',
    'ChainLower',
    'DotLower',
  ]) {
    it(`${caller} has no fallback or derived call from an inaccessible name`, () => {
      assert.deepEqual(callsFrom(result, caller), []);
    });
  }
  it('publishes access only for the exported package variable', () => {
    const reads = getRelationships(result, 'ACCESSES').filter(
      (edge) => edge.source === 'ReadUpper' || edge.source === 'ReadLower',
    );
    assert.deepEqual(
      reads.map((edge) => [edge.source, edge.target]),
      [['ReadUpper', 'Shown']],
    );
  });
});

describe('Go declared types behind an unresolved import', () => {
  let result: PipelineResult;
  before(async () => {
    result = await analyzeFixture('lang-resolution/go-qualified-declared-types');
  });
  for (const caller of ['ArchiveForeign', 'ArchiveForeignField', 'SpinGadget', 'SpinGadgetField']) {
    it(`${caller} refuses even a workspace-unique namesake`, () => {
      assert.deepEqual(callsFrom(result, caller), []);
    });
  }
});

it('carries a bound method value through a local and through a callback parameter', async () => {
  const result = await analyzeFixture('compiler-conformance/go-qualified-chain-values');
  for (const caller of ['MethodValue', 'run']) {
    const saves = callsFrom(result, caller).filter((edge) => edge.target === 'Save');
    assert.deepEqual(
      saves.map((edge) => [edge.rel.reason, edge.rel.targetId]),
      [['callable-value-flow', 'Method:models/user.go:User.Save#0']],
    );
  }
});

for (const scenario of ['independent', 'selected', 'excluded-importer', 'nearest']) {
  it(`Go module visibility and method values in the ${scenario} workspace`, async () => {
    const result = await analyzeFixture(`compiler-conformance/go-module-visibility-${scenario}`);
    const valueCalls = callsFrom(result, 'PlaceOrderValue');
    if (scenario === 'selected') {
      assert.deepEqual(
        valueCalls.map((edge) => [edge.rel.reason, edge.rel.targetId]),
        [['callable-value-flow', 'Method:billing/repository/ledger.go:Ledger.Save#0']],
      );
      return;
    }
    assert.deepEqual(getRelationships(result, 'IMPORTS'), []);
    for (const caller of ['PlaceOrder', 'PlaceOrderField', 'PlaceOrderValue']) {
      assert.deepEqual(callsFrom(result, caller), []);
    }
  });
}
