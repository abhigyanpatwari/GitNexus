import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { runPipelineFromRepo } from '../../src/core/ingestion/pipeline.js';

const fixture = fileURLToPath(new URL('../fixtures/rust-macro-evaluation/app/', import.meta.url));

describe('Rust macro argument evaluation', () => {
  const edges = new Map<string, string[]>();

  beforeAll(async () => {
    const { graph } = await runPipelineFromRepo(fixture, () => {});
    for (const node of graph.iterNodes()) {
      if (node.label === 'Function') edges.set(node.properties.name, []);
    }
    for (const edge of graph.iterRelationshipsByType('CALLS')) {
      const caller = graph.getNode(edge.sourceId)?.properties.name;
      if (caller) edges.set(caller, [...(edges.get(caller) ?? []), edge.targetId]);
    }
  }, 60000);

  it.each([
    'via_println',
    'via_print',
    'via_eprintln',
    'via_eprint',
    'via_format',
    'via_write',
    'via_writeln',
    'via_panic',
    'via_assert_eq',
    'via_assert_ne',
    'via_vec',
    'via_dbg',
    'via_matches',
    'via_forward',
    'via_import',
    'via_path',
    'via_output',
    'via_chain',
    'via_log_value',
    'via_comma',
    'via_nonident',
    'via_std_alias',
    'via_absolute_std',
    'via_absolute_wrapper',
    'via_keep',
    'sibling',
    'before_binding',
  ])('%s evaluates the source call to helper', (caller) => {
    expect(edges.get(caller)).toContain('Function:src/main.rs:helper');
  });

  it('evaluates only the fragment selected by the transcriber', () => {
    expect(edges.get('via_second')).toEqual(['Function:src/main.rs:helper']);
    expect(edges.get('before_redefinition')).toEqual(['Function:src/main.rs:helper']);
  });

  it('resolves the assertion condition and an ordinary associated function', () => {
    expect(edges.get('via_assert')).toContain('Function:src/main.rs:condition');
    expect(edges.get('direct_local_path')).toEqual(['Function:src/main.rs:MmapChoice.open#1']);
  });

  it.each([
    'via_discard',
    'via_redirect',
    'via_quote',
    'via_skip',
    'active_binding',
    'nested_discard',
    'shadow_in_argument',
    'via_shadow',
    'via_named_shadow',
    'via_fake_std',
    'via_delayed',
    'via_cfg',
    'via_deferred_argument',
    'via_diagnostic',
    'via_branch',
    'via_short_circuit',
    'via_ident',
    'via_proc',
    'via_proc_import',
    'via_glob',
    'via_external_path',
    'direct_external_path',
  ])('%s has no call to an unrelated source function', (caller) => {
    expect(edges.get(caller)).toEqual([]);
  });
  it.each(['ambiguous', 'generated'])(
    'withholds calls from the compiler-negative %s fixture',
    async (name) => {
      const dir = fileURLToPath(
        new URL(`../fixtures/rust-macro-evaluation/${name}/`, import.meta.url),
      );
      const { graph } = await runPipelineFromRepo(dir, () => {});
      expect(
        [...graph.iterNodes()].some(
          (node) => node.label === 'Function' && node.properties.name === 'helper',
        ),
      ).toBe(true);
      expect([...graph.iterRelationshipsByType('CALLS')]).toEqual([]);
    },
    60000,
  );
});
