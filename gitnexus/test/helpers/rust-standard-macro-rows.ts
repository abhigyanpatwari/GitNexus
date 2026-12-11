/**
 * The macros of `std`, `core` and `alloc` that this toolchain accepts without a feature gate, in one
 * table, and the probe that says what "all" means here.
 *
 * How the list was obtained: rustc 1.100.1 (20ddd0171 2026-11-25), target aarch64-unknown-linux-gnu,
 * has no `rust-src` and no docs installed, so the standard library cannot be read. Instead
 * `STANDARD_MACRO_PROBE` below lists every candidate name collected from the macro lists of the
 * three crates (the prelude and `macro_export` macros, the macros of `std::ptr`, `std::mem`,
 * `std::arch`, `std::task`, `std::pin`, `std::future`, the `is_*_feature_detected` family, the
 * compiler built-ins and the internal or removed names a documentation page may still mention),
 * and each was compiled as `use CRATE::MODULE::NAME;` and as `CRATE::MODULE::NAME!()` for the crates
 * `std`, `core`, `alloc` and the modules root, ptr, mem, arch, task, pin, future, hint, panic, fmt,
 * simd, intrinsics, iter, ops, thread, io, env, cell, assert_matches, range, ub_checks, sync, os and
 * process. A name that resolves and expands is `stable`, one that stops with E0658 is `unstable`,
 * one that stops with E0603 (private) or never resolves is `absent`. The claim is exactly this: no
 * stable macro of the probe list is missing from the table (the unit test fails if one is), and no
 * macro the probe found unstable or absent has a row. A macro that is on no candidate list is not
 * covered; the probe can be extended by one name and the test then says what is missing.
 *
 * `crates` are the crates that export it (`core::println!` and `alloc::dbg!` are rejected: E0433).
 * `module` is where it lives when not in the macro prelude, `root` that the crate root exports it
 * too. `arguments` says what the macro does with the expressions written in its tokens:
 *   all        evaluates each of them;
 *   assertion  evaluates its operands, the message only when the assertion fails;
 *   first      evaluates the first, the rest is a pattern, a guard (evaluated when the pattern
 *              matches) and a message (evaluated on failure);
 *   operands   evaluates the expressions of its operands (asm!); templates, directions and
 *              options hold none;
 *   none       takes literals or tokens, so no call written in it is an argument.
 * `cases` are the functions of the fixture crate `std-macros` that hold `counted()` in an argument,
 * with whether rustc runs it (its `main` asserts the counts in the debug and in the release
 * profile) and so whether the index links it. Where no call can be written, `evidence` gives the
 * rustc error for `m!(counted())`.
 */
/** A fixture function holding `counted()` in an argument. `runs` is what rustc does (the `// N`
 * comment on its line in the fixture, asserted by its `main`); `linked` is what the index does. They
 * differ only with a `why`. */
export interface StandardMacroCase {
  readonly fn: string;
  readonly runs: boolean;
  readonly linked: boolean;
  readonly why?: string;
}

const ran = (fn: string): StandardMacroCase => ({ fn, runs: true, linked: true });
const idle = (fn: string): StandardMacroCase => ({ fn, runs: false, linked: false });

export interface StandardMacroRow {
  readonly name: string;
  readonly crates: readonly string[];
  readonly arguments: 'all' | 'assertion' | 'first' | 'operands' | 'none';
  readonly assertion?: 'condition' | 'equal' | 'unequal';
  readonly diverges?: true;
  readonly items?: true;
  readonly module?: string;
  readonly root?: true;
  readonly cases: readonly StandardMacroCase[];
  readonly evidence?: string;
}

const NO_CALL = (error: string) => ({ cases: [] as const, evidence: error });

export const STANDARD_MACRO_ROWS: readonly StandardMacroRow[] = [
  { name: 'print', crates: ['std'], arguments: 'all', cases: [ran('m_print')] },
  { name: 'println', crates: ['std'], arguments: 'all', cases: [ran('m_println')] },
  { name: 'eprint', crates: ['std'], arguments: 'all', cases: [ran('m_eprint')] },
  { name: 'eprintln', crates: ['std'], arguments: 'all', cases: [ran('m_eprintln')] },
  { name: 'format', crates: ['std', 'alloc'], arguments: 'all', cases: [ran('m_format')] },
  {
    name: 'format_args',
    crates: ['std', 'core'],
    arguments: 'all',
    cases: [ran('m_format_args')],
  },
  { name: 'write', crates: ['std', 'core'], arguments: 'all', cases: [ran('m_write')] },
  { name: 'writeln', crates: ['std', 'core'], arguments: 'all', cases: [ran('m_writeln')] },
  {
    name: 'vec',
    crates: ['std', 'alloc'],
    arguments: 'all',
    cases: [ran('m_vec'), ran('m_vec_repeat')],
  },
  { name: 'dbg', crates: ['std'], arguments: 'all', cases: [ran('m_dbg')] },
  { name: 'try', crates: ['std', 'core'], arguments: 'all', cases: [ran('m_try')] },
  {
    name: 'ready',
    crates: ['std', 'core'],
    arguments: 'all',
    module: 'task',
    cases: [ran('m_ready')],
  },
  {
    name: 'pin',
    crates: ['std', 'core'],
    arguments: 'all',
    module: 'pin',
    cases: [ran('m_pin')],
  },
  {
    name: 'panic',
    crates: ['std', 'core'],
    arguments: 'all',
    diverges: true,
    cases: [ran('m_panic')],
  },
  {
    name: 'unreachable',
    crates: ['std', 'core'],
    arguments: 'all',
    diverges: true,
    cases: [ran('m_unreachable')],
  },
  {
    name: 'todo',
    crates: ['std', 'core'],
    arguments: 'all',
    diverges: true,
    cases: [ran('m_todo')],
  },
  {
    name: 'unimplemented',
    crates: ['std', 'core'],
    arguments: 'all',
    diverges: true,
    cases: [ran('m_unimplemented')],
  },
  {
    name: 'assert',
    crates: ['std', 'core'],
    arguments: 'assertion',
    assertion: 'condition',
    cases: [ran('m_assert'), idle('m_assert_message')],
  },
  {
    name: 'assert_eq',
    crates: ['std', 'core'],
    arguments: 'assertion',
    assertion: 'equal',
    cases: [ran('m_assert_eq')],
  },
  {
    name: 'assert_ne',
    crates: ['std', 'core'],
    arguments: 'assertion',
    assertion: 'unequal',
    cases: [ran('m_assert_ne')],
  },
  // The debug_assert family runs its operands only when debug assertions are on (the default of
  // `cargo run` and `cargo test`); `cargo run --release` skips them. The index takes the debug
  // reading, as it does for a branch that may run: the call is in the source and runs in a build
  // that has them on.
  {
    name: 'debug_assert',
    crates: ['std', 'core'],
    arguments: 'assertion',
    assertion: 'condition',
    cases: [ran('m_debug_assert'), idle('m_debug_assert_message')],
  },
  {
    name: 'debug_assert_eq',
    crates: ['std', 'core'],
    arguments: 'assertion',
    assertion: 'equal',
    cases: [ran('m_debug_assert_eq')],
  },
  {
    name: 'debug_assert_ne',
    crates: ['std', 'core'],
    arguments: 'assertion',
    assertion: 'unequal',
    cases: [ran('m_debug_assert_ne')],
  },
  // matches! evaluates its scrutinee and, when the pattern matches, its guard; a pattern holds no
  // call. The index does not run the match, so a guard counts like a branch that may run.
  {
    name: 'matches',
    crates: ['std', 'core'],
    arguments: 'first',
    cases: [
      ran('m_matches'),
      ran('m_matches_guard'),
      {
        fn: 'm_matches_guard_skipped',
        runs: false,
        linked: true,
        why: 'the pattern does not match, so rustc skips the guard; the index does not evaluate the match and links the guard as it links a branch that may run',
      },
    ],
  },
  // A call in the tokens of stringify! is text, not code.
  {
    name: 'stringify',
    crates: ['std', 'core'],
    arguments: 'none',
    cases: [idle('m_stringify')],
  },
  // The initializer of a thread_local! static runs on first use, not where the macro stands; it is
  // the body of a static, an item written into the block the macro stands in, so the index leaves
  // it out of the calls of the block (as for a nested fn), whether or not rustc runs it.
  {
    name: 'thread_local',
    crates: ['std'],
    arguments: 'none',
    items: true,
    cases: [
      idle('m_thread_local'),
      {
        fn: 'm_thread_local_used',
        runs: true,
        linked: false,
        why: 'the initializer is the body of a static, an item the block declares: an item is a scope of its own, left out of the calls of the block as the body of a nested fn is',
      },
    ],
  },
  // include! writes the items of the file it names. The crate-wide rule for an include! in a file
  // already withholds a whole crate, so no fixture function can hold one.
  {
    name: 'include',
    crates: ['std', 'core'],
    arguments: 'none',
    items: true,
    ...NO_CALL('argument must be a string literal'),
  },
  {
    name: 'env',
    crates: ['std', 'core'],
    arguments: 'none',
    ...NO_CALL('expected string literal'),
  },
  {
    name: 'option_env',
    crates: ['std', 'core'],
    arguments: 'none',
    ...NO_CALL('argument must be a string literal'),
  },
  { name: 'concat', crates: ['std', 'core'], arguments: 'none', ...NO_CALL('expected a literal') },
  {
    name: 'cfg',
    crates: ['std', 'core'],
    arguments: 'none',
    ...NO_CALL('malformed `cfg` macro input'),
  },
  {
    name: 'include_str',
    crates: ['std', 'core'],
    arguments: 'none',
    ...NO_CALL('argument must be a string literal'),
  },
  {
    name: 'include_bytes',
    crates: ['std', 'core'],
    arguments: 'none',
    ...NO_CALL('argument must be a string literal'),
  },
  {
    name: 'compile_error',
    crates: ['std', 'core'],
    arguments: 'none',
    ...NO_CALL('argument must be a string literal'),
  },
  {
    name: 'line',
    crates: ['std', 'core'],
    arguments: 'none',
    ...NO_CALL('line! takes no arguments'),
  },
  {
    name: 'column',
    crates: ['std', 'core'],
    arguments: 'none',
    ...NO_CALL('column! takes no arguments'),
  },
  {
    name: 'file',
    crates: ['std', 'core'],
    arguments: 'none',
    ...NO_CALL('file! takes no arguments'),
  },
  {
    name: 'module_path',
    crates: ['std', 'core'],
    arguments: 'none',
    ...NO_CALL('module_path! takes no arguments'),
  },
  // x86 only: the one argument is a string literal.
  {
    name: 'is_x86_feature_detected',
    crates: ['std'],
    arguments: 'none',
    module: 'arch',
    root: true,
    ...NO_CALL('no rules expected `(`'),
  },
  ...[
    'is_aarch64_feature_detected',
    'is_riscv_feature_detected',
    'is_loongarch_feature_detected',
    'is_s390x_feature_detected',
  ].map(
    (name): StandardMacroRow => ({
      name,
      crates: ['std'],
      arguments: 'none',
      module: 'arch',
      ...NO_CALL('no rules expected `(`'),
    }),
  ),
  // assert_matches! is matches! with a failure: the scrutinee and the guard run, the message only
  // when the assertion fails.
  {
    name: 'assert_matches',
    crates: ['std', 'core'],
    arguments: 'first',
    cases: [
      ran('m_assert_matches'),
      ran('m_assert_matches_guard'),
      idle('m_assert_matches_message'),
    ],
  },
  {
    name: 'debug_assert_matches',
    crates: ['std', 'core'],
    arguments: 'first',
    cases: [ran('m_debug_assert_matches')],
  },
  // addr_of! takes a place expression and evaluates what the place is built from.
  {
    name: 'addr_of',
    crates: ['std', 'core'],
    arguments: 'all',
    module: 'ptr',
    cases: [ran('m_addr_of')],
  },
  {
    name: 'addr_of_mut',
    crates: ['std', 'core'],
    arguments: 'all',
    module: 'ptr',
    cases: [ran('m_addr_of_mut')],
  },
  // offset_of! takes a type and field names.
  {
    name: 'offset_of',
    crates: ['std', 'core'],
    arguments: 'none',
    module: 'mem',
    ...NO_CALL('cannot find type `c` in this scope'),
  },
  // The operands of asm! are expressions: `in(reg) e`, `inout(reg) a => b` and the place of
  // `out(reg) place` are evaluated (rustc runs a call in each); a `const` operand is evaluated at
  // compile time. Templates, directions, names and options hold no expression.
  {
    name: 'asm',
    crates: ['std', 'core'],
    arguments: 'operands',
    module: 'arch',
    cases: [ran('m_asm'), ran('m_asm_named'), ran('m_asm_inout'), ran('m_asm_out')],
  },
  {
    name: 'global_asm',
    crates: ['std', 'core'],
    arguments: 'operands',
    module: 'arch',
    ...NO_CALL('cannot call non-const function in constants'),
  },
  {
    name: 'naked_asm',
    crates: ['std', 'core'],
    arguments: 'operands',
    module: 'arch',
    ...NO_CALL('cannot call non-const function in constants'),
  },
  {
    name: 'cfg_select',
    crates: ['std', 'core'],
    arguments: 'none',
    cases: [
      {
        fn: 'm_cfg_select',
        runs: true,
        linked: false,
        why: 'the selected branch is code the macro expands in place, not an argument list; the index does not select a branch',
      },
    ],
  },
];

/** The candidate names of the probe, by what rustc 1.100.1 says about each (see the header). */
export const STANDARD_MACRO_PROBE = {
  stable: [
    'print',
    'println',
    'eprint',
    'eprintln',
    'format',
    'format_args',
    'write',
    'writeln',
    'panic',
    'unreachable',
    'todo',
    'unimplemented',
    'assert',
    'assert_eq',
    'assert_ne',
    'debug_assert',
    'debug_assert_eq',
    'debug_assert_ne',
    'assert_matches',
    'debug_assert_matches',
    'matches',
    'vec',
    'dbg',
    'try',
    'env',
    'option_env',
    'concat',
    'stringify',
    'line',
    'column',
    'file',
    'module_path',
    'cfg',
    'cfg_select',
    'include',
    'include_str',
    'include_bytes',
    'compile_error',
    'thread_local',
    'ready',
    'pin',
    'is_x86_feature_detected',
    'is_aarch64_feature_detected',
    'is_riscv_feature_detected',
    'is_loongarch_feature_detected',
    'is_s390x_feature_detected',
    'offset_of',
    'addr_of',
    'addr_of_mut',
    'asm',
    'global_asm',
    'naked_asm',
  ],
  // E0658: use of an unstable library feature.
  unstable: [
    'join',
    'const_format_args',
    'format_args_nl',
    'concat_bytes',
    'trace_macros',
    'log_syntax',
    'simd_swizzle',
    'assert_unsafe_precondition',
    'panic_2015',
    'panic_2021',
    'unreachable_2015',
    'unreachable_2021',
    'is_arm_feature_detected',
    'is_mips_feature_detected',
    'is_mips64_feature_detected',
    'is_powerpc_feature_detected',
    'is_powerpc64_feature_detected',
  ],
  // Private (E0603) or no macro of that name in any probed crate and module.
  absent: [
    'const_panic',
    'concat_idents',
    'cfg_match',
    'cfg_if',
    'type_ascribe',
    'assert_failed',
    'debug_assert_nounwind',
    'pat_param',
    'offset_of_nested',
    'deref',
    'core_arch',
    'macro_metavar_expr_concat',
    'stdarch_detect_feature',
    'select_unpredictable',
    'ub_checks',
    'unsafe_pinned',
    'unreachable_unchecked',
  ],
} as const;

/** Paths whose crate says what they name, with whether rustc runs `counted()` in them. */
export const STANDARD_PATH_CASES: readonly StandardMacroCase[] = [
  ran('p_core_assert'),
  ran('p_core_assert_eq'),
  ran('p_core_matches'),
  ran('p_core_write'),
  ran('p_core_panic'),
  ran('p_alloc_vec'),
  ran('p_alloc_format'),
  ran('p_std_vec'),
  ran('p_abs_alloc_format'),
];
