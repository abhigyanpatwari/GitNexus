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
export interface StandardMacroRow {
  readonly name: string;
  readonly crates: readonly string[];
  readonly arguments: 'all' | 'assertion' | 'first' | 'none';
  readonly assertion?: 'condition' | 'equal' | 'unequal';
  readonly diverges?: true;
  readonly items?: true;
  readonly module?: string;
  readonly cases: readonly (readonly [fn: string, linked: boolean])[];
  readonly evidence?: string;
}

const NO_CALL = (error: string) => ({ cases: [] as const, evidence: error });

export const STANDARD_MACRO_ROWS: readonly StandardMacroRow[] = [
  { name: 'print', crates: ['std'], arguments: 'all', cases: [['m_print', true]] },
  { name: 'println', crates: ['std'], arguments: 'all', cases: [['m_println', true]] },
  { name: 'eprint', crates: ['std'], arguments: 'all', cases: [['m_eprint', true]] },
  { name: 'eprintln', crates: ['std'], arguments: 'all', cases: [['m_eprintln', true]] },
  { name: 'format', crates: ['std', 'alloc'], arguments: 'all', cases: [['m_format', true]] },
  {
    name: 'format_args',
    crates: ['std', 'core'],
    arguments: 'all',
    cases: [['m_format_args', true]],
  },
  { name: 'write', crates: ['std', 'core'], arguments: 'all', cases: [['m_write', true]] },
  { name: 'writeln', crates: ['std', 'core'], arguments: 'all', cases: [['m_writeln', true]] },
  {
    name: 'vec',
    crates: ['std', 'alloc'],
    arguments: 'all',
    cases: [
      ['m_vec', true],
      ['m_vec_repeat', true],
    ],
  },
  { name: 'dbg', crates: ['std'], arguments: 'all', cases: [['m_dbg', true]] },
  { name: 'try', crates: ['std', 'core'], arguments: 'all', cases: [['m_try', true]] },
  {
    name: 'ready',
    crates: ['std', 'core'],
    arguments: 'all',
    module: 'task',
    cases: [['m_ready', true]],
  },
  {
    name: 'pin',
    crates: ['std', 'core'],
    arguments: 'all',
    module: 'pin',
    cases: [['m_pin', true]],
  },
  {
    name: 'panic',
    crates: ['std', 'core'],
    arguments: 'all',
    diverges: true,
    cases: [['m_panic', true]],
  },
  {
    name: 'unreachable',
    crates: ['std', 'core'],
    arguments: 'all',
    diverges: true,
    cases: [['m_unreachable', true]],
  },
  {
    name: 'todo',
    crates: ['std', 'core'],
    arguments: 'all',
    diverges: true,
    cases: [['m_todo', true]],
  },
  {
    name: 'unimplemented',
    crates: ['std', 'core'],
    arguments: 'all',
    diverges: true,
    cases: [['m_unimplemented', true]],
  },
  {
    name: 'assert',
    crates: ['std', 'core'],
    arguments: 'assertion',
    assertion: 'condition',
    cases: [
      ['m_assert', true],
      ['m_assert_message', false],
    ],
  },
  {
    name: 'assert_eq',
    crates: ['std', 'core'],
    arguments: 'assertion',
    assertion: 'equal',
    cases: [['m_assert_eq', true]],
  },
  {
    name: 'assert_ne',
    crates: ['std', 'core'],
    arguments: 'assertion',
    assertion: 'unequal',
    cases: [['m_assert_ne', true]],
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
    cases: [
      ['m_debug_assert', true],
      ['m_debug_assert_message', false],
    ],
  },
  {
    name: 'debug_assert_eq',
    crates: ['std', 'core'],
    arguments: 'assertion',
    assertion: 'equal',
    cases: [['m_debug_assert_eq', true]],
  },
  {
    name: 'debug_assert_ne',
    crates: ['std', 'core'],
    arguments: 'assertion',
    assertion: 'unequal',
    cases: [['m_debug_assert_ne', true]],
  },
  { name: 'matches', crates: ['std', 'core'], arguments: 'first', cases: [['m_matches', true]] },
  // A call in the tokens of stringify! is text, not code.
  {
    name: 'stringify',
    crates: ['std', 'core'],
    arguments: 'none',
    cases: [['m_stringify', false]],
  },
  // The initializer of a thread_local! static runs on first use, not where the macro stands; the
  // macro writes the static into the block it stands in.
  {
    name: 'thread_local',
    crates: ['std'],
    arguments: 'none',
    items: true,
    cases: [
      ['m_thread_local', false],
      ['m_thread_local_used', false],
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
export const STANDARD_PATH_CASES: readonly (readonly [fn: string, linked: boolean])[] = [
  ['p_core_assert', true],
  ['p_core_assert_eq', true],
  ['p_core_matches', true],
  ['p_core_write', true],
  ['p_core_panic', true],
  ['p_alloc_vec', true],
  ['p_alloc_format', true],
  ['p_std_vec', true],
  ['p_abs_alloc_format', true],
];
