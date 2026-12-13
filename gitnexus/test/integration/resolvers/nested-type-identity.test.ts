import { describe, expect, it } from 'vitest';
import { getRelationships, useFixture } from './helpers.js';
import { SupportedLanguages } from 'gitnexus-shared';
import { optionalGrammarGate } from '../../helpers/optional-grammar.js';

const describeKotlin = describe.skipIf(optionalGrammarGate(SupportedLanguages.Kotlin).skip);

describeKotlin('Kotlin: same-name nested types keep their own superclass', () => {
  const run = useFixture('nested-kotlin-extends', {
    'K.kt':
      'package app\nopen class BaseA\nopen class BaseB\n' +
      'class A { class Inner : BaseA() { fun foo() = helper() } }\n' +
      'class B { class Inner : BaseB() { fun foo() = helper() } }\n' +
      'fun helper() = 1\n',
  });

  it('attaches each EXTENDS edge to its declaring class', () => {
    const edges = getRelationships(run(), 'EXTENDS')
      .map((edge) => `${edge.rel.sourceId} -> ${edge.rel.targetId}`)
      .sort();
    expect(edges).toEqual([
      'Class:K.kt:app.A.Inner -> Class:K.kt:BaseA',
      'Class:K.kt:app.B.Inner -> Class:K.kt:BaseB',
    ]);
  });

  it('attributes calls to the nested method that makes them', () => {
    const sources = getRelationships(run(), 'CALLS')
      .filter((edge) => edge.target === 'helper')
      .map((edge) => edge.rel.sourceId)
      .sort();
    expect(sources).toEqual(['Method:K.kt:app.A.Inner.foo#0', 'Method:K.kt:app.B.Inner.foo#0']);
  });
});
