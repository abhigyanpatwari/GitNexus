import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compilerPath } from '../../../toolchain.mjs';
import { it as nativeTest } from 'node:test';
import {
  beforeAll,
  describe,
  expect,
  getRelationships,
  it,
  runPipelineFromRepo,
  useFixture,
} from '../../../support/fixtures.js';
import {
  STANDARD_MACRO_ROWS,
  STANDARD_PATH_CASES,
} from '../../../../../test/helpers/rust-standard-macro-rows.js';

const fixtureDirectory = join(
  import.meta.dirname,
  '../../../../../test/fixtures/rust-macro-evaluation',
);
const fixture = join(fixtureDirectory, 'app');

describe('Rust macro argument evaluation', () => {
  const edges = new Map<string, string[]>();
  const blocks: { text: string; ids: string[] }[] = [];

  beforeAll(async () => {
    const { graph } = await runPipelineFromRepo(fixture, () => {}, { pdg: true });
    for (const node of graph.iterNodes()) {
      if (node.label === 'Function') edges.set(node.properties.name, []);
      if (node.label === 'BasicBlock') {
        const calleeIds = node.properties.calleeIds;
        blocks.push({
          text: node.properties.text ?? '',
          ids: typeof calleeIds === 'string' ? calleeIds.split('\t') : [],
        });
      }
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
    // rustc: matches! ends its first argument at the comma that ends the expression, so a comma
    // inside a tuple, a turbofish or a qualified path does not cut it (main asserts the result).
    'via_matches_tuple',
    'via_matches_turbofish',
    'via_matches_qualified',
    'via_matches_guard',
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
    'via_return',
    'via_optional_exit',
    'via_break',
    'via_continue',
    'via_break_value',
    'via_labeled_break',
    'via_inner_loop_break',
    'via_labeled_maybe',
    'via_failed_assert',
    'via_failed_assert_eq',
    'via_failed_assert_ne',
    'via_assert_message',
    'via_inner_import',
    'via_nested_block',
    'via_same_scope_glob',
    'sibling',
    'before_binding',
    'before_local_format',
    // rustc: the path names a module item that evaluates its argument.
    'via_self',
    'via_super_export',
    'via_super_module',
    'via_super_super_export',
    'qualified_module',
    'qualified_self_export',
    'qualified_same_name_evaluating',
    // rustc: a module called `std` shadows the standard crate in its parent module only.
    'via_local_std',
    'via_self_std',
    'via_super_std',
    'via_child_real_std',
    // rustc runs the guard when the pattern matches: `helper` is called (main asserts it).
    'guard_call',
    'plain_guard',
    // rustc: the `panic!` of a transcriber is the one visible where the macro is invoked, so a
    // caller's own or imported `panic!` returns and the argument after it runs.
    'via_shadowed',
    'via_imported',
    'via_block_panic',
    // rustc: a block item is in scope in its own block only (main asserts 7).
    'block_item_inner',
    'block_item_other',
    'block_standard_println_statement',
    // An item in a closure, an inner block, an `if` or a loop of the expansion is scoped to it.
    'block_nested_closure',
    'block_nested_block',
    'block_nested_if',
    'block_nested_loop',
  ])('%s evaluates the source call to helper', (caller) => {
    expect(edges.get(caller)).toContain('Function:src/main.rs:helper');
  });

  // `..` is the full range, a valid argument, so a call that takes it is a call.
  it.each(['via_matches_range', 'via_assert_range', 'via_vec_range'])(
    '%s evaluates the source call to consume_range',
    (caller) => {
      expect(edges.get(caller)).toContain('Function:src/main.rs:consume_range');
    },
  );

  // The guard of matches! calls what its pattern does not bind: a path segment, a renamed field.
  it.each([
    ['guard_path_segment', 'GuardShape.check#0'],
    ['guard_field_renamed', 'gx'],
  ])('%s evaluates the guard call to %s', (caller, callee) => {
    expect(edges.get(caller)).toContain(`Function:src/main.rs:${callee}`);
  });

  // The struct expression of the fixture is the one call of this function: its guard calls the field
  // value the pattern binds, not the module's function of that name.
  it('does not link the module function a shorthand field of the pattern binds', () => {
    expect(edges.get('guard_field_shorthand')).toEqual(['Struct:src/main.rs:GuardPoint']);
  });

  it('indexes the proc-macro crate that the via_proc cases invoke', () => {
    expect(edges.has('erase')).toBe(true);
  });

  it('evaluates only the fragment selected by the transcriber', () => {
    expect(edges.get('via_second')).toEqual(['Function:src/main.rs:helper']);
    expect(edges.get('before_redefinition')).toEqual(['Function:src/main.rs:helper']);
  });

  // A guard belongs to the pattern of its arm. `_ if false` rules its body out and the
  // `true` arm after it is still reached; an arm after an unguarded `_` is not.
  it.each([
    ['guard_false_body', ['helper']],
    ['guard_false_then_wildcard', ['helper']],
    ['guard_after_wildcard', ['helper']],
    ['guard_skipped_arm', []],
  ])('%s evaluates only the arms rustc reaches', (caller, expected) => {
    expect(edges.get(caller)).toEqual(expected.map((name) => `Function:src/main.rs:${name}`));
  });

  it('evaluates the guard and either arm after a guard that is not a literal', () => {
    expect(new Set(edges.get('guard_unknown_then_true'))).toEqual(
      new Set([
        'Function:src/main.rs:condition',
        'Function:src/main.rs:decoy',
        'Function:src/main.rs:helper',
      ]),
    );
  });

  it.each(['via_conditional', 'via_match'])('%s can evaluate either branch', (caller) => {
    expect(new Set(edges.get(caller))).toEqual(
      new Set(['Function:src/main.rs:decoy', 'Function:src/main.rs:helper']),
    );
  });

  const calleesOfBlockWith = (text: string) => {
    const matched = blocks.filter((block) => block.text.includes(text));
    expect(matched.length).toBeGreaterThan(0);
    return matched.flatMap((block) => block.ids).filter(Boolean);
  };

  it('associates the evaluated call with its own CFG block', () => {
    expect(calleesOfBlockWith('/* cfg_keep */')).toContain('Function:src/main.rs:helper');
    expect(calleesOfBlockWith('/* cfg_drop */')).not.toContain('Function:src/main.rs:helper');
  });

  // A closure body is not entered when its value is built, so the call inside
  // it has no resolved reference and the block of the macro call cannot own it,
  // whether the closure is never called or called by the callee.
  it('does not give the enclosing block the calls inside a closure argument', () => {
    expect(calleesOfBlockWith('forward!(|| helper())')).toEqual([]);
    expect(calleesOfBlockWith('forward!(defer(|| helper()))')).toEqual([
      'Function:src/main.rs:defer',
    ]);
    expect(calleesOfBlockWith('forward!(run_now(|| helper()))')).toEqual([
      'Function:src/main.rs:run_now',
    ]);
  });

  // The same property for every construct that holds a body without running it:
  // an async block, a nested fn item, a closure in a block, a closure holding a
  // macro call and a move closure. rustc runs none of them (main asserts 0), and
  // no call inside lands on the block of the macro statement.
  // The closure inside macro arguments is part of the tokens, not a function scope of the graph: no
  // block gets the call inside its body as a callee, and the calls around it stay with the block.
  // Run the Rust resolution suite with npm run test:conformance:rust.
  it.each([
    ['assert!(items.iter().all(|x| check_item(x)))', []],
    ['vec![make_with(|| closure_body_call())]', ['Function:src/main.rs:make_with']],
  ])(
    'gives a block the callees around the closure of a macro argument only: %s',
    (text, expected) => {
      expect(calleesOfBlockWith(text)).toEqual(expected);
    },
  );

  it.each([
    ['forward!(spawn_unused(async { helper() }))', ['Function:src/main.rs:spawn_unused']],
    ['forward!({ fn inner() -> i32 { helper() } 0 })', []],
    ['forward!({ let _f = || helper(); 0 })', []],
    ['forward!(defer(|| forward!(helper())))', ['Function:src/main.rs:defer']],
    ['forward!(defer(move || { decoy(); helper() }))', ['Function:src/main.rs:defer']],
  ])('keeps the body held by %s out of the enclosing block', (text, expected) => {
    expect(calleesOfBlockWith(text)).toEqual(expected);
  });

  // rustc runs a loop body as often as main asserts. A body that may run is
  // linked like a conditional branch; the index does not count iterations, so
  // an empty `for` is linked too.
  it.each([
    'loop_for_body',
    'loop_for_iterable',
    'loop_for_empty',
    'loop_while_body',
    'loop_while_condition',
    'loop_while_let',
    'loop_if_let',
    'loop_until_break',
    'loop_break_value',
    'loop_labeled',
    'loop_in_transcriber',
    // rustc runs `counted` once: the inner break leaves the inner loop, a labeled
    // break leaves the loop its label names.
    'loop_inner_break_then_call',
    'loop_labeled_break_leaves_outer',
    'loop_labeled_break_inside_labeled',
    // rustc runs `counted` once: the expansion of the macro leaves the loop, through a break its
    // transcriber writes or through an argument it evaluates.
    'loop_macro_break',
    'loop_macro_chain_break',
    'loop_macro_arg_break',
    'loop_macro_std_arg_break',
    'loop_macro_labeled_arg_break',
    'loop_macro_lifetime',
    // The index cannot read a proc macro, so it may break the loop; this one does (main asserts 1).
    'loop_macro_proc_break',
    // A `let ... else` or an `if` with one diverging branch does not end the sequence (main asserts 1).
    'let_else_keeps',
    // A break below a label that a nearer construct declares again leaves that one (main asserts).
    'label_outer_from_inner',
    'label_outer_block_from_inner',
    'let_if_keeps',
  ])('%s evaluates the source call to counted', (caller) => {
    expect(edges.get(caller)).toContain('Function:src/main.rs:counted');
  });

  // A local item is a scope of its own (main asserts the counts in the row comments): the call of
  // the block around it is linked, its body and the names it declares are left out.
  it.each([
    'item_fn_unused',
    'item_fn_called',
    'item_impl',
    'item_const',
    'item_static',
    'item_mod',
    'closure_unused',
    'closure_called',
    'async_awaited',
    'async_unused',
    'item_with_use',
    'closure_with_use',
  ])('%s links only the call of the block around the item', (caller) => {
    expect(edges.get(caller)).toEqual(['Function:src/main.rs:counted']);
  });

  // A break or continue in a transcriber orders the fragments around it (main asserts the counts):
  // `or_break!` runs its argument and then breaks, `skip_rest!` never runs its second one.
  it.each([
    ['transcriber_or_break', ['peek']],
    ['transcriber_continue', ['counted']],
    ['transcriber_loop_break', ['counted']],
  ])('%s evaluates the fragments that run', (caller, expected) => {
    expect(edges.get(caller)).toEqual(expected.map((name) => `Function:src/main.rs:${name}`));
  });

  it('evaluates an awaited call written in a macro argument', () => {
    expect(edges.get('via_await')).toEqual(['Function:src/main.rs:async_helper']);
    expect(edges.get('via_transcriber_await')).toEqual(['Function:src/main.rs:async_helper']);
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
    'via_discarded_await',
    'after_break',
    'after_continue',
    'after_labeled_return',
    'after_labeled_continue',
    'via_branch',
    'via_early_exit',
    'via_known_exit',
    'via_short_circuit',
    'via_ident',
    // `erase` is indexed (app/opaque), yet a proc macro is code that runs at
    // compile time, not a macro_rules! arm: its arguments are never evaluated.
    'via_proc',
    'via_proc_import',
    'via_glob',
    'via_external_path',
    'direct_external_path',
    'via_outer_import',
    'via_inner_erase',
    'via_inner_user',
    // A loop body the macro never reaches: after a break, behind a literal false
    // condition, inside a closure, after a loop that never ends.
    'loop_after_break',
    'loop_while_false',
    'loop_closure_body',
    'loop_after_endless',
    // The break belongs to a loop nested in the outer one, to a closure's or a nested
    // fn's own loop, or to an async block's: the outer loop never completes (main asserts 0).
    'loop_inner_break_stays_inside',
    'loop_inner_labeled_break_stays_inside',
    'loop_inner_while_break_stays_inside',
    'loop_inner_for_break_stays_inside',
    'loop_closure_break_stays_inside',
    'loop_nested_fn_break_stays_inside',
    'loop_async_break_stays_inside',
    // No expansion of these macros leaves the loop (a standard macro, a workspace macro without a
    // break or with a break in a loop of its own, a return, a break that leaves a nested loop), or
    // the block panics before the call.
    'loop_macro_absolute_println',
    'loop_macro_println',
    'loop_macro_format',
    'loop_macro_vec',
    'loop_macro_assert',
    'loop_macro_noop',
    'loop_macro_own_loop',
    'loop_macro_labeled_own',
    'loop_macro_return',
    'loop_macro_nested_break',
    'loop_macro_panic',
    'loop_macro_unreachable',
    'after_panic',
    'after_unreachable',
    // A statement whose value diverges ends the sequence (main asserts 0): a `let` initializer, an
    // argument of a call, an element of a tuple.
    // The label is the nearer construct's, so the outer loop or block does not end (main asserts 0),
    // or it never ends.
    'label_shadow_loop',
    'label_shadow_block',
    'label_shadow_loop_block',
    'label_shadow_unlabeled',
    'label_endless_loop',
    'label_endless_continue',
    'label_endless_block',
    // The guard of matches! calls the value the pattern binds, a field or the binding itself.
    'guard_binding',
    'guard_at_binding',
    'after_let_return',
    'after_let_panic',
    'after_call_argument_return',
    'after_tuple_return',
    // The standard `panic!` of a transcriber ends it before `helper` (main asserts a panic).
    'via_real_panic',
    // rustc: an item macro in a block defines `helper` for the whole block and the blocks nested
    // in it, so these calls name the local item, not the module's function (main asserts 100).
    'block_item_before',
    'block_item_after',
    'block_item_nested',
    'block_item_braces',
    // rustc: the caller's println! writes `helper`, so the call is the local item's.
    'block_shadowed_println_item',
    // The path names a module item whose arm drops its argument.
    'via_self_dropped',
    'via_super_export_dropped',
    'qualified_module_dropped',
    'qualified_same_name_discarding',
    // The local `std` module's macro drops its argument.
    'via_local_std_dropped',
  ])('%s has no call to an unrelated source function', (caller) => {
    expect(edges.get(caller)).toEqual([]);
  });
  // Index a fixture once for all its callers. Keep only the edge ids between assertions.
  const fixtureEdges = new Map<string, Promise<Map<string, string[]>>>();
  const calleesIn = async (fixtureName: string, caller: string): Promise<string[]> => {
    let edgesByCaller = fixtureEdges.get(fixtureName);
    if (!edgesByCaller) {
      edgesByCaller = (async () => {
        const { graph } = await runPipelineFromRepo(join(fixtureDirectory, fixtureName), () => {});
        const byCaller = new Map<string, string[]>();
        for (const edge of graph.iterRelationshipsByType('CALLS')) {
          const name = graph.getNode(edge.sourceId)?.properties.name;
          if (!name) continue;
          const ids = byCaller.get(name) ?? [];
          ids.push(edge.targetId);
          byCaller.set(name, ids);
        }
        return byCaller;
      })();
      fixtureEdges.set(fixtureName, edgesByCaller);
    }
    return (await edgesByCaller).get(caller) ?? [];
  };

  // rustc: a glob import hides a standard macro only if the module it imports exports a macro of
  // that name (the `ambiguous` fixture below has those). An unrelated glob, a glob of a std
  // module and a glob that exports another macro leave `format!` and `std::format!` alone. So does
  // a glob of a module whose own glob is private, and a cycle of re-exports with no foreign glob;
  // a glob of the crate outside the index in another module (`elsewhere`) does not matter here.
  it.each([
    'via_unrelated_format',
    'via_function_named_format',
    'private_alias_sibling',
    'via_unrelated_std_path',
    'via_std_glob_format',
    'via_other_macro_glob',
    'via_hidden_format',
    'via_cycle_format',
    // A glob that resolves in the index by another spelling: a local enum, a relative path,
    // `super`, and a crate of the workspace.
    'via_enum_glob_format',
    'via_relative_glob_format',
    'via_super_glob_format',
    'via_crate_glob_format',
    // A glob the importer cannot reach is no export to it: a private glob of a crate, a
    // `pub(crate)` glob of another crate, a `pub(super)` glob seen from outside the parent.
    'via_private_crate_glob_format',
    'via_crate_visible_glob_format',
    'via_outside_super_format',
    // The glob of a crate names its root: a `pub use` inside a module of the crate is that module's.
    'via_hidden_module_glob_format',
    'via_open_module_root_format',
    // A restricted glob that an outer `pub use` publishes keeps its boundary.
    'via_nest_outside_format',
    'via_nest_in_outside_format',
  ])(
    '%s evaluates the source call to helper next to a glob import',
    async (caller) => {
      expect(await calleesIn('globs', caller)).toContain('Function:src/main.rs:helper');
    },
    60000,
  );

  // The glob can reach a glob that did not resolve, by what its module republishes: the index cannot
  // tell that rustc, which sees `globs_ext` export no macro, still runs the call, so it is left out.
  it.each([
    'via_republished_format',
    'via_two_hops_format',
    'via_open_cycle_format',
    'via_open_crate_glob_format',
    // The globs the importer can reach: the crate sees a `pub(crate)` glob, the parent a
    // `pub(super)` one, and a child module its parent's private glob.
    'via_super_visible_format',
    'via_crate_scoped_format',
    'via_private_child_format',
    'private_alias_child',
    // The module's own glob reaches the importer of that module.
    'via_open_module_glob_format',
    'via_nest_inside_format',
  ])(
    '%s leaves the call out next to a glob that reaches an unresolved glob',
    async (caller) => {
      expect(await calleesIn('globs', caller)).toEqual([]);
    },
    60000,
  );

  it('keeps the direct call next to the opaque nested macro', async () => {
    expect(await calleesIn('globs', 'via_nest_crate_format')).toEqual([
      'Function:src/main.rs:nest_crate.a.ci',
    ]);
  }, 60000);

  // rustc: a module called `std` at the crate root shadows the standard crate in the root module
  // (`std::m!`, `self::std::m!`) and is named by `crate::std::m!` and `super::std::m!` anywhere;
  // a child module that declares no `std` of its own still means the crate.
  it.each([
    'via_bare_root',
    'via_self_root',
    'via_crate_root',
    'via_crate_from_child',
    'via_super_from_child',
    'via_child_real_std',
    'via_inner_standard_import',
  ])(
    '%s evaluates the source call to helper next to a module called std',
    async (caller) => {
      expect(await calleesIn('local-std', caller)).toContain('Function:src/main.rs:helper');
    },
    60000,
  );

  it.each(['via_bare_root_dropped', 'via_crate_dropped', 'via_inner_replacement_import'])(
    '%s drops its argument with the module called std',
    async (caller) => {
      expect(await calleesIn('local-std', caller)).toEqual([]);
    },
    60000,
  );

  // rustc: a path that names the crate `std` does not depend on the macro prelude, which a
  // `#[macro_use]` module makes opaque to the index; a path that names a workspace crate is looked
  // up in that crate (the crate root owns every `#[macro_export]` macro), not taken for `std`.
  it.each([
    'via_absolute_println',
    'via_absolute_format',
    'via_absolute_dbg',
    'via_absolute_keep',
    'via_relative_keep',
    'via_absolute_deep',
  ])(
    '%s evaluates the source call to helper behind an absolute or crate path',
    async (caller) => {
      expect(await calleesIn('abs-paths', caller)).toContain('Function:src/main.rs:helper');
    },
    60000,
  );

  it.each([
    'via_absolute_drop',
    'via_relative_drop',
    'via_unindexed_keep',
    'via_same_named_module',
  ])(
    '%s links no call: the macro drops its argument or lies outside the index',
    async (caller) => {
      expect(await calleesIn('abs-paths', caller)).toEqual([]);
    },
    60000,
  );

  // rustc: `extern crate stub as std` makes `::std` the workspace crate `stub`, whose `println!`
  // drops its arguments.
  it('does not take ::std for the standard library when the crate rebinds the name', async () => {
    expect(await calleesIn('std-alias', 'via_alias_println')).toEqual([]);
  }, 60000);

  // A call in a macro argument is linked as the same call outside the macro is: next to a statement
  // macro that is not known to write items, both the plain call and the argument call are linked.
  it.each([
    'block_stmt_println',
    'block_stmt_assert',
    'block_stmt_debug_assert',
    'block_stmt_dbg',
    'block_stmt_vec',
    'block_stmt_unresolved',
  ])('%s links the plain call and the call in a macro argument', (caller) => {
    expect(new Set(edges.get(caller))).toEqual(
      new Set(['Function:src/main.rs:helper', 'Function:src/main.rs:actual']),
    );
  });

  // One row per standard macro (test/helpers/rust-standard-macro-rows.ts); the fixture crate holds
  // `counted()` in an argument of each and its `main` asserts what rustc runs, in the debug and the
  // release profile. The index links the call exactly where rustc may run it.
  it('records the const function in an evaluated standard macro argument', async () => {
    expect(await calleesIn('std-macros', 'm_const_dbg')).toEqual([
      'Function:src/main.rs:const_payload',
    ]);
  });

  it.each([
    ...STANDARD_MACRO_ROWS.flatMap((row) =>
      row.cases.map(({ fn, linked }) => [row.name, fn, linked] as const),
    ),
    ...STANDARD_PATH_CASES.map(({ fn, linked }) => ['path', fn, linked] as const),
  ])(
    '%s: %s links the call in its argument as rustc runs it: %s',
    async (_name, fn, linked) => {
      const callees = await calleesIn('std-macros', fn);
      expect(callees.includes('Function:src/main.rs:counted')).toBe(linked);
    },
    60000,
  );

  // rustc: an import is visible in the module that writes it and its blocks only: not in a child
  // module (file or inline), nor in the parent of the module that writes it.
  it.each([
    'via_body_other',
    'via_inline_child',
    'via_file_child',
    'via_parent_of_import',
    'via_type_glob',
    'via_reexported_type',
    'via_raw_module',
    'via_raw_macro',
    'via_raw_both',
    'via_named_type',
    'via_named_alias',
    'via_macro_std',
    'via_macro_glob',
    'via_named_macro',
    'via_raw_first',
    'via_raw_last',
    'via_raw_keyword',
    'via_raw_standard',
    'via_raw_global',
    'via_raw_alias',
    'via_nested_type_glob',
    'via_reexported_enum',
  ])(
    '%s evaluates the source call to helper where no import replaces the macro',
    async (caller) => {
      expect(await calleesIn('module-imports', caller)).toContain('Function:src/main.rs:helper');
    },
    60000,
  );

  it.each(['via_root', 'via_body_import', 'via_inline_import', 'via_local_mod_std'])(
    '%s links no call: the import in scope replaces the macro',
    async (caller) => {
      expect(await calleesIn('module-imports', caller)).toEqual([]);
    },
    60000,
  );

  // rustc: a `std` that another module declares or imports is no name in a module that writes a glob
  // of the standard crate, so its `format!` is the standard macro (the crate runs every row).
  it.each([
    'via_std_star_format',
    'via_prelude_star_format',
    'via_collections_star_format',
    'via_functions_format',
    // A macro called like a standard one that ANOTHER module declares is not this glob's.
    'via_empty_glob_format',
    'via_empty_glob_println',
  ])(
    '%s evaluates the source call to helper next to a standard glob',
    async (caller) => {
      expect(await calleesIn('std-names', caller)).toContain('Function:src/main.rs:helper');
    },
    60000,
  );

  // rustc: `extern crate other as r#core;` at the root renames `core` for the whole crate and leaves
  // `std` and `alloc` alone; an `extern crate` inside a module binds its name in that module only.
  it.each([
    'via_std_absolute',
    'via_std_relative',
    'via_child_std',
    'via_nested_absolute',
    'via_nested_std',
    'via_root_alloc',
  ])(
    '%s evaluates the source call to helper next to a renamed crate',
    async (caller) => {
      expect(await calleesIn('std-rebind', caller)).toContain('Function:src/main.rs:helper');
    },
    60000,
  );

  it.each([
    'via_raw_shadow',
    'via_core_absolute',
    'via_core_relative',
    'via_child_core',
    'via_nested_alloc',
  ])(
    '%s links no call: the name is the renamed crate, whose macro drops its arguments',
    async (caller) => {
      expect(await calleesIn('std-rebind', caller)).toEqual([]);
    },
    60000,
  );

  it('resolves a local standard-named macro beside a known glob with the prelude disabled', async () => {
    expect(await calleesIn('no-prelude', 'via_local_macro_with_glob')).toContain(
      'Function:src/main.rs:helper',
    );
  }, 60000);

  // rustc: under `#[no_implicit_prelude]` a bare `std` needs a binding of its own in the module.
  it.each([
    'via_use_std',
    'via_extern_std',
    'via_alias_std',
    'via_absolute_std',
    'via_child_own_std',
    // Outside the modules the attribute governs, the bare `std` is the extern prelude's.
    'via_free_std',
    'via_sibling_std',
    'via_inner_attribute_std',
    'via_file_std',
  ])(
    '%s evaluates the source call to helper where the module binds the standard crate',
    async (caller) => {
      expect(await calleesIn('no-prelude', caller)).toContain('Function:src/main.rs:helper');
    },
    60000,
  );

  // An import through the parent's import is not followed.
  it.each(['via_super_std'])(
    '%s leaves the call out: no binding of the standard crate is proven here',
    async (caller) => {
      expect(await calleesIn('no-prelude', caller)).toEqual([]);
    },
    60000,
  );

  // Compiler-negative (rustc: E0433): the attribute is inherited by the modules inside the module
  // that carries it and governs the whole crate at the crate root; the sibling outside is valid.
  it.each([
    ['no-prelude-negative', 'inherited', []],
    ['no-prelude-negative', 'inside', []],
    ['no-prelude-negative', 'outside', ['Function:main.rs:helper']],
    // A module file declared with the attribute, and the module file declared inside it.
    ['no-prelude-negative', 'from_file', []],
    ['no-prelude-negative', 'from_nested_file', []],
    ['no-prelude-root-negative', 'whole_crate', []],
  ])(
    'the bare std of %s (%s) is linked as the attribute allows',
    async (fixture, caller, expected) => {
      expect(await calleesIn(fixture, caller)).toEqual(expected);
    },
    60000,
  );

  for (const fixtureName of ['std-macros', 'module-imports', 'std-rebind']) {
    nativeTest(
      `executes ${fixtureName} assertions in debug and release`,
      { timeout: 125000 },
      () => {
        const source = join(fixtureDirectory, fixtureName);
        const cargo = compilerPath('cargo');
        const rustc = compilerPath('rustc');
        const cwd = mkdtempSync(join(tmpdir(), 'gitnexus-rust-macro-'));
        try {
          copyFileSync(join(source, 'Cargo.toml'), join(cwd, 'Cargo.toml'));
          cpSync(join(source, 'src'), join(cwd, 'src'), { recursive: true });
          if (fixtureName === 'std-rebind')
            cpSync(join(source, 'other'), join(cwd, 'other'), { recursive: true });
          for (const profile of [[], ['--release']]) {
            const run = spawnSync(cargo, ['run', '--offline', '--quiet', ...profile], {
              cwd,
              env: { ...process.env, RUSTC: rustc },
              encoding: 'utf8',
              timeout: 60000,
            });
            if (run.error) throw run.error;
            expect(run.status, run.stderr).toBe(0);
          }
        } finally {
          rmSync(cwd, { recursive: true, force: true });
        }
      },
    );
  }

  // The table is the specification: what it says rustc runs is what the fixture's comment says (its
  // `main` asserts the counts), and a row where the index differs from rustc says why.
  const allCases = [...STANDARD_MACRO_ROWS.flatMap((row) => row.cases), ...STANDARD_PATH_CASES];
  const standardLines = readFileSync(
    join(fixtureDirectory, 'std-macros/src/main.rs'),
    'utf8',
  ).split('\n');
  // The run count a fixture function states: the digit of the `// N` comment closing its line.
  const statedRuns = (fn: string): string | undefined => {
    const line = standardLines.find((text) => text.startsWith(`fn ${fn}(`));
    const comment = line?.lastIndexOf('// ');
    return line === undefined || comment === undefined || comment < 0
      ? undefined
      : line.charAt(comment + 3);
  };

  // A case that `main` never calls is only compiled: every case has to be run and counted there.
  const standardMain = standardLines.slice(standardLines.findIndex((l) => l.startsWith('fn main')));
  const mainIdentifiers = new Set(standardMain.join('\n').split(/\W+/u));
  it.each(allCases.map((row) => [row.fn, row] as const))(
    '%s: the table agrees with the fixture on what rustc runs',
    (fn, row) => {
      expect(mainIdentifiers.has(fn)).toBe(true);
      const stated = statedRuns(fn);
      expect(stated).toMatch(/^\d$/u);
      expect(stated !== '0').toBe(row.runs);
      expect(row.runs === row.linked || (row.why ?? '').length > 0).toBe(true);
    },
  );

  it.each(['ambiguous', 'generated'])(
    'withholds calls from the compiler-negative %s fixture',
    async (name) => {
      const dir = join(fixtureDirectory, name);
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

describe('Rust expression includes', () => {
  const app = useFixture('rust-include-expression', {
    'src/value.inc': '42',
    'src/main.rs': `mod display;
fn main() { let n = include!("value.inc"); display::show(n); }`,
    'src/display.rs': `fn twice(n: i32) -> i32 { n * 2 }
pub fn show(n: i32) { println!("{}", twice(n)); }`,
  });

  it('keeps macro argument calls in another file of the crate', () => {
    expect(
      getRelationships(app(), 'CALLS')
        .filter((edge) => edge.target === 'twice')
        .map((edge) => edge.rel.sourceId),
    ).toEqual(['Function:src/display.rs:show']);
  });
});

// rustc runs only ordinary's hit(). A type or value can share an import with
// an exported or prelude macro. Neither macro here evaluates its argument.
describe('Rust unqualified imports across namespaces', () => {
  const local = useFixture('rust-import-namespace-overlap', {
    'src/main.rs': `#![allow(non_camel_case_types, unused_imports)]
mod nested {
    #[macro_export] macro_rules! erase { ($e:expr) => { 0 } }
}
pub struct erase {}
pub use erase as vec;
pub fn stringify() {}
pub use stringify as assert;
pub struct Payload {}
pub use Payload as println;

fn hit() -> i32 { 42 }
mod consumer {
    use crate::{vec,assert,println};
    pub fn exported() -> i32 { vec!(crate::hit()) }
    pub fn builtin() -> &'static str { assert!(crate::hit() == 0) }
    pub fn ordinary() { println!("{}", crate::hit()) }
}
fn main(){
    assert_eq!(consumer::exported(),0);
    assert_eq!(consumer::builtin(),"crate::hit() == 0");
    consumer::ordinary();
}`,
  });
  const external = useFixture('rust-import-extern-prelude', {
    'Cargo.toml': `[package]
name = "names"
version = "1.0.0"
edition = "2021"
[dependencies]
vendor = { path = "vendor" }
`,
    'src/main.rs': `#![allow(non_camel_case_types, unused_imports)]
mod declarations {
    pub fn vendor() {}
    pub use vendor as std;
}
fn hit() -> i32 { panic!() }
mod consumer {
    use crate::declarations::std;
    pub fn vendor_call() -> i32 { std::assert!(crate::hit() == 0) }
}
fn main(){assert_eq!(consumer::vendor_call(),0)}`,
    'vendor/Cargo.toml': `[package]
name = "vendor"
version = "1.0.0"
edition = "2021"
`,
    'vendor/src/lib.rs': '#[macro_export] macro_rules! assert { ($e:expr) => { 0 } }',
  });

  it('checks both the exported macro and the prelude before relying on a type or value', () => {
    const { graph } = local();
    for (const fn of ['exported', 'builtin', 'ordinary']) {
      expect(graph.getNode('Function:src/main.rs:consumer.' + fn)).toBeDefined();
    }
    expect(
      getRelationships(local(), 'CALLS')
        .filter((e) => e.target === 'hit')
        .map((e) => e.rel.sourceId),
    ).toEqual(['Function:src/main.rs:consumer.ordinary']);
  });

  it('allows an external crate to share a name with a function re-exported as std', () => {
    expect(external().graph.getNode('Function:src/main.rs:consumer.vendor_call')).toBeDefined();
    expect(getRelationships(external(), 'CALLS').filter((e) => e.target === 'hit')).toEqual([]);
  });
});
