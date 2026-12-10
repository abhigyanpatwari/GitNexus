/**
 * Every macro of `std`, `core` and `alloc` that rustc 1.100.1 accepts without a feature gate, in one
 * table. `crates` are the crates that export it (`core::println!` and `alloc::dbg!` are rejected:
 * E0433). `arguments` says what the macro does with the expressions written in its tokens:
 *   all        evaluates each of them;
 *   assertion  evaluates its operands, the message only when the assertion fails;
 *   first      evaluates the first, the rest is a pattern;
 *   none       takes literals or tokens, so no call written in it runs.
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
  readonly arguments: 'all' | 'assertion' | 'first' | 'none';
  readonly assertion?: 'condition' | 'equal' | 'unequal';
  readonly diverges?: true;
  readonly items?: true;
  readonly module?: string;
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
    ...NO_CALL('no rules expected `(`'),
  },
];

/** Macros rustc 1.100.1 rejects without a feature gate, so they are not in the table:
 * `std::future::join!` (E0658 future_join) and `assert_matches!` (no `std::assert_matches` macro). */
export const UNSTABLE_STANDARD_MACROS = ['join', 'assert_matches'] as const;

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
