import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { getRelationships, useDirectoryFixture } from '../support/fixtures.js';
import { assertMethodDeclaration } from '../support/method-declaration.js';

describe('Python union receiver publications', () => {
  const result = useDirectoryFixture('lang-resolution/python-union-receiver');

  function targetsFrom(source: string, type = 'CALLS'): string[] {
    const pipeline = result();
    assert.ok(
      pipeline.graph.nodes.some(({ properties }) => properties.name === source),
      source,
    );
    return getRelationships(pipeline, type)
      .filter((edge) => edge.source === source)
      .map((edge) => edge.rel.targetId);
  }

  it('identifies the method declarations at their original source positions', () => {
    for (const [file, line, name, id] of [
      ['servers.py', 2, 'enrich', 'Method:servers.py:ServerBase.enrich#0'],
      ['guards.py', 28, 'get', 'Method:guards.py:LocalFirst.get#1'],
      ['guards.py', 16, 'static', 'Method:guards.py:Shared.static#0'],
      ['guards.py', 9, 'go', 'Method:guards.py:Shared.go#0'],
      ['keywords.py', 87, 'first', 'Method:keywords.py:Chain.first#1'],
    ] as const) {
      assertMethodDeclaration(result(), { file, line, column: 4, name, id });
    }
    // Variadic methods have unsuffixed IDs. Fixed arities carry a count.
    const baseMethods = [
      'm0#0',
      'm1#1',
      'm2#2',
      'm3#2',
      'm4',
      'm5',
      'm6',
      'm7#1',
      'm8#1',
      'm9',
      'm10#5',
      'm11',
    ];
    for (const [index, method] of baseMethods.entries()) {
      assertMethodDeclaration(result(), {
        file: 'keywords.py',
        line: 5 + index,
        column: 4,
        name: `m${index}`,
        id: `Method:keywords.py:Base.${method}`,
      });
    }
  });

  it('publishes exactly one outgoing call from each common-member probe', () => {
    for (const source of [
      'param_shared',
      'param_typing_union',
      'param_qualified_typing_union',
      'param_nullable_union',
      'param_qualified_arms',
      'param_quoted_union',
      'field_shared',
      'field_qualified_arms',
      'param_optional_union',
      'param_combining_mark',
      'complete_mro',
      'explicit_owner',
      'common_static',
      'typing_alias',
      'module_alias',
      'eager_union',
    ]) {
      assert.equal(targetsFrom(source).length, 1, source);
    }
  });

  it('leaves callers without a provable common implementation free of CALLS edges', () => {
    for (const source of [
      'param_overridden',
      'field_overridden',
      'param_different_owners',
      'param_unknown_arm',
      'container_of_union',
      'param_quoted_arms',
      'builtin_base',
      'library_base',
      'field_builtin',
      'bad_arity',
      'bad_keyword',
      'nullable_dunder',
      'abstract_call',
      'replaced_call',
      'overloaded_union',
      'fake_union',
      'fake_optional',
      'shadowed_union',
      'deferred_shadow',
      'deferred_optional',
      'private_member',
      'redirected_member',
      'replaced_typing',
      'global_rebound_union',
    ]) {
      assert.deepEqual(targetsFrom(source), [], source);
    }
  });

  it('publishes one member for each accepted argument list and none for each rejected list', () => {
    for (let index = 0; index < 27; index++) {
      const source = `binds_${index}`;
      assert.equal(targetsFrom(source).length, 1, source);
    }
    for (let index = 0; index < 36; index++) {
      const source = `refused_${index}`;
      assert.deepEqual(targetsFrom(source), [], source);
    }
  });

  it('declines Chain.first when the inner call rejects its keyword argument', () => {
    assert.deepEqual(
      targetsFrom('refused_chain').filter((id) => id.includes('Chain.first')),
      [],
    );
  });

  it('records an unresolved receiver for the outer call on the fluent union result', () => {
    const outer = result().resolutionOutcomes.filter(
      (outcome) =>
        outcome.kind === 'suppressed' &&
        outcome.filePath === 'keywords.py' &&
        outcome.name === 'second' &&
        outcome.range.startLine === 91 &&
        outcome.range.startCol === 44 &&
        outcome.range.endLine === 91 &&
        outcome.range.endCol === 68,
    );
    assert.equal(outer.length, 1);
    assert.partialDeepStrictEqual(outer[0], {
      reason: 'receiver-unresolved',
      receiverShape: 'chain-call',
      receiverOrigin: 'unknown',
    });
    assert.deepEqual(
      targetsFrom('binds_chain').filter((id) => id === 'Method:keywords.py:Chain.second#1'),
      [],
    );
  });

  it('keeps the call on a user-defined generic Union distinct from the server classes', () => {
    assert.deepEqual(
      targetsFrom('local_generic_named_union').filter((id) => id.includes('ServerBase.enrich')),
      [],
    );
  });

  it('declines nominal method lookup for a generic with the typing Union spelling', () => {
    const targets = targetsFrom('local_generic_named_union');
    assert.deepEqual(
      targets.filter((id) => id === 'Method:generic_union.py:Union.enrich#0'),
      [],
    );
  });

  it('confines union inference to calls when publishing attribute reads', () => {
    for (const source of ['builtin_access', 'field_access', 'property_access', 'method_access']) {
      const shared = targetsFrom(source, 'ACCESSES').filter((id) => id.includes('Shared.'));
      assert.deepEqual(shared, [], source);
    }
  });

  it('leaves the script dispatch through globals().items() unresolved', () => {
    const dynamicTargets = getRelationships(result(), 'CALLS').filter(
      (edge) =>
        edge.sourceFilePath === 'keywords.py' &&
        edge.sourceLabel === 'File' &&
        /^(?:binds_|refused_)/u.test(edge.target),
    );
    assert.deepEqual(dynamicTargets, []);
  });
});
