import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import tsParser from '@typescript-eslint/parser';
import { ESLint, RuleTester } from 'eslint';
import rule from './no-inline-confidence.ts';

RuleTester.describe = describe;
RuleTester.it = it;

const tester = new RuleTester({ languageOptions: { parser: tsParser } });
const error = { messageId: 'useEdgeConfidence' };

tester.run('no-inline-confidence', rule, {
  valid: [
    'const edge = { confidence: EdgeConfidence.x };',
    'function emit(confidence: number = EdgeConfidence.x) {}',
    'const DEFAULT_CONFIDENCE = EdgeConfidence.x;',
    'class Edge { get confidence() { return EdgeConfidence.x; } }',
    'const edge = { confidence: computed, weight: 0.85 };',
    'const CONFIDENCE_EPSILON = 0.001;',
    'const edge = { [confidence]: 0.85 };',
    'const edge = { [`${key}`]: 0.5 };',
    'const confidence = a ? EdgeConfidence.x : EdgeConfidence.y;',
    'const e = { confidence: weights[0] };',
    'const e = { confidence: EdgeConfidence.a - EdgeConfidence.b };',
    'const confidence = targets.size === 1 ? EdgeConfidence.a : EdgeConfidence.b;',
    'const confidence = () => { const retries = 3; return EdgeConfidence.resolvedReference; };',
    'const edge = { confidence(retries = 3) { function attempts() { return 7; } return EdgeConfidence.x; } };',
    'const e = { confidence: n > 0 && ok ? EdgeConfidence.a : EdgeConfidence.b };',
    'tryEmitEdge(a, b, c, d, e, f, g, EdgeConfidence.resolvedReference)',
    'tryEmitEdge(a, b, c, d, e, f, g)',
    'otherFn(a, b, c, d, e, f, g, 0.85)',
    'addRelationship(graph, type, source, target, reason, EdgeConfidence.x)',
    'addRelationship(graph, type, source, target, reason)',
    'graph.addRelationship(edge, 0.85)',
  ],
  invalid: [
    { code: 'const edge = { confidence: 0.85 };', errors: [error] },
    { code: 'function emit(confidence: number = 0.85) {}', errors: [error] },
    { code: 'const DEFAULT_CONFIDENCE = 0.85;', errors: [error] },
    { code: "const edge = { ['confidence']: 0.85 };", errors: [error] },
    { code: 'const edge = { [`confidence`]: 0.5 };', errors: [error] },
    { code: 'class Edge { confidence = 0.85; }', errors: [error] },
    { code: 'class Edge { get confidence() { return 0.85; } }', errors: [error] },
    { code: 'edge.confidence = 0.85;', errors: [error] },
    { code: 'obj[`confidence`] = 0.5;', errors: [error] },
    { code: 'confidence = -0.85;', errors: [error] },
    { code: 'const confidence = a ? 1.0 : 0.85;', errors: [error, error] },
    { code: 'const e = { confidence: ok ? 1.0 : 0.7 };', errors: [error, error] },
    { code: 'const e = { confidence: c * 0.8 };', errors: [error] },
    { code: 'const e = { confidence: x ?? 0.5 };', errors: [error] },
    { code: 'const e = { confidence: 0.85 as number };', errors: [error] },
    { code: 'const confidence = mean([0.8, , 0.9]);', errors: [error, error] },
    { code: 'const confidence = (0.85 satisfies number)!;', errors: [error] },
    { code: 'const confidence = () => 0.85;', errors: [error] },
    {
      code: 'const confidence = function (retries = 3) { if (retries) return 0.85; return EdgeConfidence.x; };',
      errors: [error],
    },
    {
      code: 'const confidence = () => { function log() { return 3; } const e = { confidence: 0.5 }; return e.confidence; };',
      errors: [error],
    },
    { code: 'edge.confidence *= 0.8;', errors: [error] },
    { code: 'confidence /= 2;', errors: [error] },
    { code: 'confidence += 0.1;', errors: [error] },
    { code: 'const e = { confidence: score / 2 };', errors: [error] },
    { code: 'const e = { confidence: 1 - penalty };', errors: [error] },
    { code: 'const e = { confidence: Math.min(1, x) };', errors: [error] },
    { code: 'const e = { confidence: -(0.5) };', errors: [error] },
    { code: 'tryEmitEdge(a, b, c, d, e, f, g, 0.85)', errors: [error] },
    {
      code: 'tryEmitEdgeWithExplicitTargetId(a, b, c, d, e, f, g, x ? 1.0 : 0.85)',
      errors: [error, error],
    },
    { code: 'emitInterfaceDispatchFor(a, b, c, d, 0.85, e)', errors: [error] },
    { code: 'addRelationship(graph, type, source, target, reason, 0.9)', errors: [error] },
    {
      code: 'addRelationship(graph, type, source, target, reason, p ? 0.8 : 0.9)',
      errors: [error, error],
    },
  ],
});

it('reports each inline confidence once with the ingestion ESLint config', async () => {
  const eslint = new ESLint({ cwd: fileURLToPath(new URL('..', import.meta.url)) });
  const code = [
    'const { confidence = 0.85 } = edge;',
    'const { confidence: score = 0.85 } = edge;',
    'const { weight: DEFAULT_CONFIDENCE = 0.85 } = edge;',
    'edge.confidence = (other.confidence = 0.85);',
    'class Edge { get confidence() { return enabled ? EdgeConfidence.x : 0.85; } }',
  ].join('\n');
  const [result] = await eslint.lintText(code, {
    filePath: 'gitnexus/src/core/ingestion/call-processor.ts',
  });
  const lines = result.messages
    .filter(({ ruleId }) => ruleId === 'gitnexus/no-inline-confidence')
    .map(({ line }) => line);
  assert.deepEqual(lines, [1, 2, 3, 4, 5]);
});

it('applies to the language providers, reference emission and DI', async () => {
  const eslint = new ESLint({ cwd: fileURLToPath(new URL('..', import.meta.url)) });
  for (const filePath of [
    'gitnexus/src/core/ingestion/languages/vue/scope-resolver.ts',
    'gitnexus/src/core/ingestion/emit-references.ts',
    'gitnexus/src/core/ingestion/pipeline-phases/di.ts',
  ]) {
    const [result] = await eslint.lintText('const edge = { confidence: 0.85 };', { filePath });
    const ruleIds = result.messages.map(({ ruleId }) => ruleId);
    assert.ok(ruleIds.includes('gitnexus/no-inline-confidence'), filePath);
  }
});
