/**
 * Calls written in macro arguments (#1388). tree-sitter leaves those arguments
 * as a flat `token_tree`, so these pin which ones become call references, where
 * they are positioned, and which spellings are deliberately left alone.
 */
import { describe, it, expect } from 'vitest';
import { compareCodeUnits } from '../../../../src/lib/utils.js';
import type { CaptureMatch, Range } from 'gitnexus-shared';
import { emitRustScopeCaptures } from '../../../../src/core/ingestion/languages/rust/index.js';

import {
  collectRustCaptureSideChannel,
  synthesizeRustMacroArgumentCalls,
} from '../../../../src/core/ingestion/languages/rust/captures.js';
import {
  STANDARD_MACRO_ROWS,
  STANDARD_MACRO_PROBE,
} from '../../../helpers/rust-standard-macro-rows.js';
import { parseMacroSource } from '../../../../src/core/ingestion/languages/rust/macro-argument-calls.js';
import {
  standardMacro,
  macroDefinitionEvaluation,
  macroWritesItems,
  statementWritesItems,
  standardMacroAt,
  standardMacroFacts,
  standardMacroNames,
  isStandardCrate,
  type MacroEvaluation,
} from '../../../../src/core/ingestion/languages/rust/macro-evaluation.js';

// These cases exercise argument syntax and ranges with known workspace definitions.
// The integration fixture checks the registry's selection across files and imports.
const definitions = parseMacroSource(`
macro_rules! custom { ($a:expr, $b:expr) => { ($a, $b) }; ($a:expr) => { $a } }
macro_rules! wrap { ($e:expr) => { $e } }
macro_rules! awaited { ($e:expr) => { $e.await } }
macro_rules! g_printerr { ($($t:tt)*) => { std::eprintln!($($t)*) } }
macro_rules! outer { ($a:expr, $b:expr) => { ($a, $b) } }
macro_rules! inner { ($a:expr, $b:expr) => { ($a, $b) } }
macro_rules! halt { () => { break } }
macro_rules! halt_then_break { () => {{ panic!("halt"); break; }} }
macro_rules! chain_halt { () => { halt!() } }
macro_rules! noop { () => { 0 } }
macro_rules! spin_once { () => { loop { break; } } }
macro_rules! spin_forwarded { () => { loop { halt!(); } } }
macro_rules! bail { ($e:expr) => { return $e } }
macro_rules! or_break { ($e:expr) => { match $e { Some(v) => v, None => break } } }
macro_rules! skip_rest { ($a:expr, $b:expr) => {{ $a; continue; $b }} }
macro_rules! until { ($e:expr) => { loop { $e; break; } } }
macro_rules! leave_to { ($l:lifetime) => { break $l } }
macro_rules! halting { ($a:expr, $b:expr) => {{ panic!("x"); $a + $b }} }
macro_rules! halting_std { ($a:expr, $b:expr) => {{ std::panic!("x"); $a + $b }} }
macro_rules! make_fn { ($n:ident) => { fn $n() -> i32 { 100 } } }
macro_rules! pair_fn { ($n:ident) => { make_fn!($n); } }
macro_rules! log_it { ($e:expr) => { println!("{}", $e) } }
macro_rules! nest_closure { ($n:ident) => { let _f = || { fn $n() -> i32 { 100 } $n() }; } }
macro_rules! nest_block { ($n:ident) => {{ fn $n() -> i32 { 100 } }} }
macro_rules! nest_if { ($n:ident) => { if true { fn $n() -> i32 { 100 } } } }
macro_rules! nest_loop { ($n:ident) => { loop { fn $n() -> i32 { 100 } break; } } }
macro_rules! nest_use { ($n:ident) => { let _f = || { use m::*; 1 }; } }
macro_rules! nest_call { ($n:ident) => { let _f = || { make_fn!($n); }; } }
macro_rules! nest_fn { ($n:ident) => { fn outer() { fn $n() -> i32 { 100 } } } }
macro_rules! nest_mod { ($n:ident) => { mod inner { pub fn $n() {} } } }
macro_rules! wrap_include { () => { include!("items.rs"); } }
macro_rules! wrap_include_std { () => { std::include!("items.rs"); } }
macro_rules! wrap_include_core { () => { ::core::include!("items.rs") } }
macro_rules! chain_include { () => { wrap_include!(); } }
macro_rules! wrap_thread_local { () => { thread_local! { static X: i32 = 1; } } }
macro_rules! noisy { () => { println!(0); } }
macro_rules! noisy_vec { () => { vec![1]; } }
macro_rules! quiet { ($($t:tt)*) => { 0 } }
`).namedChildren;
const contracts = new Map(
  definitions.map(
    (node) => [node.childForFieldName('name')!.text, macroDefinitionEvaluation(node)] as const,
  ),
);

const CALL_TAGS = [
  '@reference.call.free',
  '@reference.call.member',
  '@reference.call.constructor',
] as const;

type Resolve = (path: string) => MacroEvaluation | undefined;
// The standard macro a path names, as the resolver reads it (`std::task::ready`, `::core::matches`).
const STANDARD_PATH = /^(::)?(std|core|alloc)::(?:(\w+)::)?(?:r#)?(\w+)$/u;
function standardByPath(path: string): MacroEvaluation | undefined {
  const [, , crate, module, name] = STANDARD_PATH.exec(path) ?? [];
  return isStandardCrate(crate) ? standardMacroAt(name, crate, module) : undefined;
}
const resolveKnown: Resolve = (path) =>
  contracts.get(path) ?? standardMacro(path.replace(/^r#/u, '')) ?? standardByPath(path);

function callMatches(source: string, resolve: Resolve = resolveKnown): CaptureMatch[] {
  const direct = emitRustScopeCaptures(source, 'src/lib.rs');
  const inputs = collectRustCaptureSideChannel('src/lib.rs')?.invocations ?? {};
  const evaluated = Object.values(inputs).flatMap((input) =>
    synthesizeRustMacroArgumentCalls(input, resolve),
  );
  return [...direct, ...evaluated].filter((match) =>
    CALL_TAGS.some((tag) => match[tag] !== undefined),
  );
}

/** The source text a range points at, so a shifted position cannot pass. */
function textAt(source: string, range: Range): string {
  const lines = source.split('\n').slice(range.startLine - 1, range.endLine);
  const last = lines.length - 1;
  lines[last] = lines[last]!.slice(0, range.endCol);
  lines[0] = lines[0]!.slice(range.startCol);
  return lines.join('\n');
}

function calls(body: string, resolve?: Resolve): string[] {
  const source = `fn caller() { ${body} }`;
  return callMatches(source, resolve)
    .map((match) => {
      const anchor = CALL_TAGS.map((tag) => match[tag]).find((capture) => capture !== undefined)!;
      return textAt(source, anchor.range);
    })
    .sort();
}

describe('Rust calls in macro arguments', () => {
  it.each([
    ['println!("{}", helper(1));', ['helper(1)']],
    ['wrap!({ let Build = 1; Build::revision() });', ['Build::revision()']],
    ['wrap!({ let r#Build = 1; wrap!(Build::revision()) });', ['Build::revision()']],
    ['matches!(value, Some(Build) if Build::revision() == Build);', ['Build::revision()']],
    ['wrap!({ type stamp = Build; wrap!(stamp()) });', ['stamp()']],
    ['wrap!({ type Build = Alternate; Build::revision() });', []],
    ['wrap!({ type Build = Alternate; wrap!(Build::revision()) });', []],
    ['wrap!({ let Build = 0; Build::new().finish() });', ['Build::new()', 'Build::new().finish()']],
    ['wrap!({ let Build = 0; Build {} });', ['Build {}']],
    ['wrap!({ let Build = 0; Build.run() });', []],
    ['wrap!({ let Build = 0; Build() });', []],
    ['format!("{x}", x = helper());', ['helper()']],
    ['let v = vec![first(), second()];', ['first()', 'second()']],
    ['let v = vec![filler(); size()];', ['filler()', 'size()']],
    ['assert_eq!(left(), right(), "{}", detail());', ['detail()', 'left()', 'right()']],
    ['assert!(false, "{}", detail());', ['detail()']],
    ['assert!(ready(), "{}", detail());', ['detail()', 'ready()']],
    ['assert_eq!(1, 2, "{}", detail());', ['detail()']],
    ['assert_ne!(1, 1, "{}", detail());', ['detail()']],
    ['loop { wrap!({ helper(); break; }); }', ['helper()']],
    ['loop { wrap!({ helper(); continue; }); }', ['helper()']],
    ['let v = loop { wrap!(break helper()); };', ['helper()']],
    ["wrap!({ 'done: { break 'done; } helper() });", ['helper()']],
    ["wrap!({ 'a: { if ready() { break 'a; } return 1; } helper() });", ['helper()', 'ready()']],
    ['wrap!({ loop { break; } helper() });', ['helper()']],
    ['wrap!(for x in items() { helper(x); });', ['helper(x)', 'items()']],
    ['wrap!(for _ in [] as [i32; 0] { helper(); });', ['helper()']],
    ['wrap!(while ready() { helper(); });', ['helper()', 'ready()']],
    ['wrap!(while let Some(x) = next() { helper(x); });', ['helper(x)', 'next()']],
    ['wrap!(if let Some(x) = next() { helper(x); });', ['helper(x)', 'next()']],
    ["wrap!('outer: loop { loop { helper(); break 'outer; } });", ['helper()']],
    ['wrap!(loop { helper(); break; });', ['helper()']],
    ['wrap!({ loop { helper(); break; } after() });', ['after()', 'helper()']],
    // `stop!` names no macro the index knows: it may break.
    ['wrap!({ loop { stop!(); } helper() });', ['helper()']],
    // A break or continue in a transcriber orders the fragments around it, as in an argument.
    ['or_break!(next());', ['next()']],
    ['skip_rest!(first(), second());', ['first()']],
    ['until!(helper());', ['helper()']],
    ['wrap!({ loop { or_break!(next()); } helper() });', ['helper()', 'next()']],
    // A macro that can leave the loop: its transcriber writes a break, or an argument it evaluates does.
    ['wrap!({ loop { halt!(); } helper() });', ['helper()']],
    ['wrap!({ loop { chain_halt!(); } helper() });', ['helper()']],
    // rustc: a label passed in as a lifetime fragment names the caller's loop, however deep.
    ["wrap!({ 'outer: loop { loop { leave_to!('outer); } } helper() });", ['helper()']],
    ['wrap!({ loop { wrap!(break); } helper() });', ['helper()']],
    ['wrap!({ loop { println!("{}", { break; 1 }); } helper() });', ['helper()']],
    ["wrap!({ 'outer: loop { loop { wrap!(break 'outer); } } helper() });", ['helper()']],
    ['wrap!({ loop { println!("x"); if ready() { break; } } helper() });', ['helper()', 'ready()']],
    // A guard belongs to the pattern of its arm: it reads names, it binds none.
    ['wrap!(match x { k if k == helper() => 1, _ => 0 });', ['helper()']],
    ['wrap!(match x { k if helper(k) => other(k), _ => 0 });', ['helper(k)', 'other(k)']],
    ['wrap!(match true { _ if false => decoy(), true => helper(), false => 5 });', ['helper()']],
    ['wrap!(match 3 { _ if false => decoy(), _ => helper() });', ['helper()']],
    ['wrap!({ match flag { true => return, false => return }; helper() });', []],
    ['wrap!({ match flag { true => return, false => () }; helper() });', ['helper()']],
    // rustc: a labeled break leaves the loop its label names, an unlabeled one the loop around it.
    ["wrap!({ 'outer: loop { loop { break 'outer; } } after() });", ['after()']],
    ["wrap!({ 'a: loop { 'b: loop { break 'a; } } after() });", ['after()']],
    ['wrap!({ loop { loop { break; } helper(); break; } });', ['helper()']],
    ["wrap!({ 'a: loop { 'b: loop { break 'a; } } helper() });", ['helper()']],
    ["wrap!({ 'a: { 'b: { break 'a; } } helper() });", ['helper()']],
    ['let v = wrap!(loop { break helper(); });', ['helper()']],
    ['wrap!(for helper() in items() {});', ['items()']],
    ['wrap!(helper().await);', ['helper()']],
    ['awaited!(helper());', ['helper()']],
    ['log::warn!("{}", utils::describe(code));', []],
    ['println!("{}", self.repo.load());', ['self.repo.load()']],
    ['println!("{}", items.drain(..).count());', ['items.drain(..)', 'items.drain(..).count()']],
    ['custom!(first(), [second()]);', ['first()', 'second()']],
    ['println!("{}", format!("{}", vec![deep()].len()));', ['deep()', 'vec![deep()].len()']],
    ['let v = vec![Point { x: 1 }];', ['Point { x: 1 }']],
    // A local item is a scope of its own: the calls around it are read, its body is not.
    ['wrap!({ fn local() { inner(); } do_work(); });', ['do_work()']],
    ['wrap!({ fn local() { inner(); } local(); do_work(); });', ['do_work()']],
    ['wrap!({ #[inline] fn local() { inner(); } do_work(); });', ['do_work()']],
    ['wrap!({ fn local() { use m::*; inner(); } do_work(); });', ['do_work()']],
    ['wrap!({ struct S; impl S { fn m(&self) { inner(); } } do_work(); });', ['do_work()']],
    ['wrap!({ const K: i32 = konst(); do_work(); });', ['do_work()']],
    ['wrap!({ static S: i32 = konst(); do_work(); });', ['do_work()']],
    ['wrap!({ mod m { pub fn f() { inner(); } } do_work(); });', ['do_work()']],
    ['wrap!({ let f = || inner(); do_work(); });', ['do_work()']],
    ['wrap!({ let f = || inner(); f(); do_work(); });', ['do_work()']],
    ['wrap!({ let f = || { use m::*; inner() }; do_work(); });', ['do_work()']],
    ['wrap!({ let f = async { use m::*; inner() }; do_work(); });', ['do_work()']],
    ['wrap!({ let f = async { inner() }; do_work(); });', ['do_work()']],
    ['wrap!({ async { inner() }.await; do_work(); });', ['do_work()']],
    // The call whose argument returns is evaluated, the call after it is not (see the rows below).
    ['wrap!({ run(return); helper() });', ['run(return)']],
    // A statement macro whose arms write no item brings no name into the block.
    ['wrap!({ wrap!(1); helper() });', ['helper()']],
    ['wrap!({ log_it!(1); helper() });', ['helper()']],
    // A trailing invocation without `;` is an expression, where rustc accepts no item.
    ['wrap!({ helper(); make_fn!(1) });', ['helper()']],
    // An item in a scope of its own (a closure, an inner block, an `if`, a loop) is not in the block
    // that invokes the macro.
    ['wrap!({ nest_closure!(helper); helper() });', ['helper()']],
    ['wrap!({ nest_block!(helper); helper() });', ['helper()']],
    ['wrap!({ nest_if!(helper); helper() });', ['helper()']],
    ['wrap!({ nest_loop!(helper); helper() });', ['helper()']],
    ['wrap!({ nest_use!(helper); helper() });', ['helper()']],
    ['wrap!({ nest_call!(helper); helper() });', ['helper()']],
    // A statement macro that is not known to write items leaves the names of its block alone, as it
    // does for the plain call written beside it: an unresolved one, a standard one, an unreadable one.
    ['wrap!({ stop!(); helper() });', ['helper()']],
    ['wrap!({ log::info!("x"); helper() });', ['helper()']],
    ['wrap!({ debug_assert!(true); helper() });', ['helper()']],
    ['wrap!({ println!("x"); helper() });', ['helper()']],
    ['wrap!({ quiet!(1); helper() });', ['helper()']],
    // Only a diverging value ends the sequence: a let-else diverges in its else block alone.
    ['wrap!({ let Some(v) = opt() else { return; }; helper(v) });', ['helper(v)', 'opt()']],
    // `..` is the full range, a valid argument; only an assignment target takes it for a rest.
    ['custom!(value, Shape::Circle(..));', ['Shape::Circle(..)']],
    ['let hit = matches!(consume(..), _);', ['consume(..)']],
    ['assert!(consume(..) == x);', ['consume(..)']],
    ['let v = vec![take(a, ..), other(..n)];', ['other(..n)', 'take(a, ..)']],
    ['println!("{}", pick(..));', ['pick(..)']],
    ['wrap!({ (a, ..) = pair(); });', ['pair()']],
    ['wrap!({ let _ = if ready() { return; } else { 1 }; helper() });', ['helper()', 'ready()']],
    ['wrap!({ let _ = { helper(); 1 }; after() });', ['after()', 'helper()']],
    // matches! ends its first argument at the comma that ends the expression: one inside a tuple,
    // a turbofish or a qualified path is not that comma, and a guard follows the pattern.
    ['let hit = matches!((make(), value), (x, y));', ['make()']],
    ['let hit = matches!(pair::<A, B>(first()), Some(_));', ['first()']],
    [
      'let hit = matches!(<T as Pair<A, B>>::make(first()), Some(_));',
      ['<T as Pair<A, B>>::make(first())', 'first()'],
    ],
    [
      'let hit = matches!(pair::<A, B>(first()), Some(v) if v == second());',
      ['first()', 'second()'],
    ],
    // The pattern of matches! holds no call; its guard runs when the pattern matches and may call
    // what the pattern does not bind.
    ['let hit = matches!(first(), Shape::Circle(..));', ['first()']],
    ['let hit = matches!(first(), Some(v) if second(v));', ['first()', 'second(v)']],
    ['let hit = matches!(x, _ if accept::<A, B>(first(), second()));', ['first()', 'second()']],
    [
      'let hit = matches!(x, _ if accept::<A, B>(first(), second()), /* trailing */);',
      ['first()', 'second()'],
    ],
    ['let hit = matches!(first(), Some(v) if v > limit());', ['first()', 'limit()']],
    ['let hit = matches!(x, f if f());', []],
    // A path segment, a constant, the name of a tuple struct or a struct bind nothing; a field
    // renamed in the pattern is not the name the guard calls (rustc runs the module's function).
    ['let hit = matches!(value, Kind::Variant(x) if Kind::check());', ['Kind::check()']],
    ['let hit = matches!(x, Wrapper(w) if Wrapper(1));', ['Wrapper(1)']],
    ['let hit = matches!(x, Point { x: a, .. } if x());', ['x()']],
    ['let hit = matches!(x, Shape::Circle(r) if Shape::new(r));', ['Shape::new(r)']],
    // A lone identifier may be a constant or a binding, which the syntax cannot tell: it counts as
    // a binding, for that name only; the other calls of the guard stay.
    ['let hit = matches!(x, LIMIT | None if limit() && LIMIT());', ['limit()']],
    // A binding of any form is a value the guard calls.
    ['let hit = matches!(x, Point { x, .. } if x());', []],
    ['let hit = matches!(x, n @ Some(_) if n());', []],
    ['let hit = matches!(x, ref mut r if r());', []],
    ['let hit = matches!(x, [first, .., last] if first() && last());', []],
    ['let hit = matches!(x, &(a, b) if a() && b() && other());', ['other()']],
    ['let hit = matches!(x, Some(f) | Other(f) if f(1) && check());', ['check()']],
    ['let hit = matches!(classify("é😀"), Ünï(_) if limit(),);', ['classify("é😀")', 'limit()']],
    [
      'let hit = matches!(x,\n        Some(v)\n            if gate(v) && other());',
      ['gate(v)', 'other()'],
    ],
    ['let hit = matches!(|a: i32, b: i32| a + b, _);', []],
    ['let hit = matches!(x as Vec<A, B>, _);', []],
  ])('captures the calls in %s', (body, expected) => {
    expect(calls(body)).toEqual(expected);
  });

  it.each([
    ['brace-delimited invocations', 'items! { fn made() { helper() } }'],
    ['argument lists that are not expressions', 'log::info!(target: "net", "{}", helper());'],
    ['stringify!', 'let s = stringify!(helper());'],
    ['cfg!', 'let on = cfg!(all(unix, not(windows)));'],
    ['quote!', 'let t = quote!(helper());'],
    ['a stringify! nested in another macro', 'println!("{}", stringify!(helper()));'],
    ['a diagnostic that cannot run (true condition)', 'assert!(true, "{}", detail());'],
    ['a diagnostic that cannot run (equal literals)', 'assert_eq!(7, 7, "{}", detail());'],
    ['a diagnostic that cannot run (unequal literals)', 'assert_ne!(1, 2, "{}", detail());'],
    ['a call after a return in a labeled block', "wrap!({ 'done: { return 1; } helper() });"],
    [
      'a call after a labeled continue',
      "'outer: loop { wrap!({ 'a: { continue 'outer; } helper() }); }",
    ],
    ['a call after break', 'loop { wrap!({ break; helper() }); }'],
    ['a call after a break inside a loop body', 'wrap!(loop { break; helper(); });'],
    ['a loop body behind a literal false condition', 'wrap!(while false { helper(); });'],
    ['a call after a loop that has no break', 'wrap!({ loop { return; } helper() });'],
    [
      'an arm after an unguarded wildcard, guard included',
      'wrap!(match x { _ => 0, k if helper(k) => 1 });',
    ],
    [
      'a call after a loop whose only break leaves a loop nested in it',
      'wrap!({ loop { loop { break; } return; } helper() });',
    ],
    [
      'a call after a loop whose only break is labeled for a nested loop',
      "wrap!({ 'a: loop { 'b: loop { break 'b; } return; } helper() });",
    ],
    [
      'a call after a loop whose only break leaves a while nested in it',
      'wrap!({ loop { while true { break; } return; } helper() });',
    ],
    [
      'a call after a loop whose only break leaves a for nested in it',
      'wrap!({ loop { for _ in 0..2 { break; } return; } helper() });',
    ],
    [
      'a call after a loop whose only break sits in a closure body',
      'wrap!({ loop { let f = || { loop { break; } }; return; } helper() });',
    ],
    [
      'a call after a loop whose only break sits in a nested fn body',
      'wrap!({ loop { fn inner() { loop { break; } } return; } helper() });',
    ],
    [
      'a call after a loop whose only break sits in an async block',
      'wrap!({ loop { let f = async { loop { break; } }; return; } helper() });',
    ],
    ['a closure created in a loop body', 'wrap!(loop { let f = || helper(); break; });'],
    ['a call after continue', 'loop { wrap!({ continue; helper() }); }'],
    // Only a macro whose expansion can break the loop makes the code after the loop reachable.
    ['a call after a loop that only prints', 'wrap!({ loop { println!("x"); } helper() });'],
    [
      'a call after a loop that only formats',
      'wrap!({ loop { let _ = format!("x"); } helper() });',
    ],
    [
      'a call after a loop that only builds a vec',
      'wrap!({ loop { let _ = vec![1]; } helper() });',
    ],
    ['a call after a loop that only asserts', 'wrap!({ loop { assert!(true); } helper() });'],
    ['a call after a loop that panics', 'wrap!({ loop { panic!("x"); } helper() });'],
    ['a call after a loop that is unreachable', 'wrap!({ loop { unreachable!(); } helper() });'],
    [
      'a call after a loop of a workspace macro without a break',
      'wrap!({ loop { noop!(); } helper() });',
    ],
    [
      'a call after a loop of a macro whose break is in a loop of its own',
      'wrap!({ loop { spin_once!(); } helper() });',
    ],
    ['a call after a loop of a macro that returns', 'wrap!({ loop { bail!(1); } helper() });'],
    [
      'a call after an outer loop whose forwarded break exits only the transcriber loop',
      'wrap!({ loop { spin_forwarded!(); } helper() });',
    ],
    [
      'a call after a loop whose only break is a macro in a loop nested in it',
      'wrap!({ loop { loop { halt!(); } return; } helper() });',
    ],
    ['a call after panic!', 'wrap!({ panic!("x"); helper() });'],
    // A label that a nearer construct declares again is that construct's (rustc warns, and the outer
    // loop or block is not left); a loop that never ends reaches nothing after it.
    [
      'a call after a loop whose inner loop shadows its label',
      "wrap!({ 'a: loop { 'a: loop { break 'a; } return; } helper() });",
    ],
    [
      'a call after a block that returns before a shadowing block',
      "wrap!({ 'a: { return; 'a: { break 'a; } } helper() });",
    ],
    [
      'a call after a loop whose inner block shadows its label',
      "wrap!({ 'a: loop { 'a: { break 'a; } return; } helper() });",
    ],
    [
      'a call after a shadowing loop with an unlabeled break',
      "wrap!({ 'a: loop { 'a: loop { break; } return; } helper() });",
    ],
    [
      'a call after a loop that never ends through a shadowed label',
      "wrap!({ 'a: loop { 'a: loop { break 'a; } } helper() });",
    ],
    [
      'a call after a loop that continues a shadowed label',
      "wrap!({ 'a: loop { 'a: loop { continue 'a; } } helper() });",
    ],
    // A statement whose value diverges ends the sequence, whatever form the value takes.
    ['a call after a let whose initializer returns', 'wrap!({ let _ = { return; }; helper() });'],
    [
      'a call after a typed let whose initializer panics',
      'wrap!({ let _: i32 = panic!("x"); helper() });',
    ],
    [
      'a call after a let whose initializer is a loop without break',
      'wrap!({ let _ = loop {}; helper() });',
    ],
    ['a call after a tuple that holds a return', 'wrap!({ let t = (return, 1); helper() });'],
    ['a call after an assignment of a return', 'wrap!({ let mut x = 0; x = return; helper() });'],
    // The transcriber's panic! is the standard one here, so it ends the arm before the second argument.
    ['the argument after a standard panic! in a transcriber', 'halting!(1, helper());'],
    ['a call after unreachable!', 'wrap!({ unreachable!(); helper() });'],
    ['a macro_rules body', 'macro_rules! m { () => { helper() }; }'],
    ['wildcard patterns', 'custom!(value, Some(_));'],
    // A rest in the target of an assignment is a pattern, as is a wildcard (rustc: `P(a, ..) = v`).
    ['a rest in an assignment target', 'wrap!({ Shape::Circle(a, ..) = value; });'],
    ['a rest in a nested assignment target', 'wrap!({ (a, Shape::Circle(b, ..)) = value; });'],
    ['a closure parameter being called', 'custom!(|helper| helper());'],
    ['a name bound outside a nested macro', 'custom!(|helper| format!("{}", wrap!([helper()])));'],
    // The item binds the name the call after it writes, so that call is not the outer function.
    ['a call to the local fn that shadows it', 'wrap!({ fn do_work() {} do_work(); });'],
    ['a local import next to the call', 'wrap!({ use m::*; do_work(); });'],
    // An item macro defines `helper` for the whole block, the call before it included (rustc).
    ['a call in a block with an item macro', 'wrap!({ make_fn!(helper); helper() });'],
    ['a call before an item macro in its block', 'wrap!({ helper(); make_fn!(helper); });'],
    ['a call in a block with a statement include!', 'wrap!({ include!("items.rs"); helper() });'],
    ['a call in a block with a wrapped include!', 'wrap!({ wrap_include!(); helper() });'],
    ['a call in a block with a wrapped std::include!', 'wrap!({ wrap_include_std!(); helper() });'],
    [
      'a call in a block with a wrapped ::core::include!',
      'wrap!({ wrap_include_core!(); helper() });',
    ],
    ['a call in a block with a chained include!', 'wrap!({ chain_include!(); helper() });'],
    [
      'a call in a block with a thread_local!',
      'wrap!({ thread_local! { static X: i32 = 1; } helper() });',
    ],
    [
      'a call in a block with a wrapped thread_local!',
      'wrap!({ wrap_thread_local!(); helper() });',
    ],
    ['a call in a block with an item in a nested fn', 'wrap!({ nest_fn!(helper); helper() });'],
    ['a call in a block with a module the macro writes', 'wrap!({ nest_mod!(helper); helper() });'],
    ['a call after a brace-delimited item macro', 'wrap!({ make_fn! { helper } helper() });'],
    [
      'a call in a block nested in one with an item macro',
      'wrap!({ pair_fn!(helper); { helper() } });',
    ],
    ['a macro defined next to the call', 'wrap!({ macro_rules! m { () => {} } do_work(); });'],
    ['a cfg-gated statement next to the call', 'wrap!({ #[cfg(any())] do_work(); 0 });'],
    ['an attribute on a module', 'wrap!({ #[macro_use] mod m { } do_work(); });'],
  ])('captures nothing from %s', (_label, body) => {
    expect(calls(body)).toEqual([]);
  });

  // rustc: a macro the transcriber invokes is the one visible where the macro is invoked, whether
  // the caller defines it or imports it (call site, textual scope). The standard `panic!` ends the
  // arm; a `panic!` that is not standard, or that the index cannot resolve, does not.
  it.each([
    ['the standard panic!', resolveKnown, []],
    [
      'a panic! the caller defines or imports',
      (path: string) => (path === 'panic' ? contracts.get('quiet') : resolveKnown(path)),
      ['helper()'],
    ],
    [
      'a panic! the index cannot resolve',
      (path: string) => (path === 'panic' ? undefined : resolveKnown(path)),
      ['helper()'],
    ],
  ])('reads the transcriber panic! as %s', (_label, resolve, expected) => {
    expect(calls('halting!(1, helper());', resolve)).toEqual(expected);
    expect(calls('wrap!({ loop { halt_then_break!(); } helper() });', resolve)).toEqual(expected);
  });

  // A statement of a transcriber that is written with a standard name binds the macro visible where
  // the macro is invoked: when that is the caller's macro and it writes items, the block is tainted.
  it.each([
    ['the standard println!', resolveKnown, ['helper()']],
    [
      'a println! the caller defines to write an item',
      (path: string) => (path === 'println' ? contracts.get('make_fn') : resolveKnown(path)),
      [],
    ],
    [
      'a println! the caller defines that writes none',
      (path: string) => (path === 'println' ? contracts.get('wrap') : resolveKnown(path)),
      ['helper()'],
    ],
  ])('reads the statement println! of a transcriber as %s', (_label, resolve, expected) => {
    expect(calls('wrap!({ noisy!(); helper() });', resolve)).toEqual(expected);
  });

  it('reads a std::panic! path of a transcriber the same way', () => {
    const resolveStd: Resolve = (path) => resolveKnown(path.replace(/^std::/u, ''));
    expect(calls('halting_std!(1, helper());', resolveStd)).toEqual([]);
    const shadowed: Resolve = (path) =>
      path === 'std::panic' ? contracts.get('quiet') : resolveStd(path);
    expect(calls('halting_std!(1, helper());', shadowed)).toEqual(['helper()']);
  });

  it('keeps the arm as read when a cached arm has no panic! facts', () => {
    const arm = contracts.get('halting');
    const {
      cautious: _cautious,
      assumed: _assumed,
      ...cached
    } = (arm as unknown as { rules: object[] }).rules[0] as Record<string, unknown>;
    const stale = { rules: [cached] } as unknown as MacroEvaluation;
    const resolve = (path: string) => (path === 'halting' ? stale : standardMacro(path));
    expect(
      calls('halting!(1, helper());', (path) => (path === 'panic' ? undefined : resolve(path))),
    ).toEqual([]);
  });

  it.each([
    ['an arm that writes an item', 'make_fn', true],
    ['an arm that invokes a macro that writes one', 'pair_fn', true],
    ['an arm that writes an expression and invokes a standard macro', 'log_it', false],
    ['an arm that only returns its argument', 'wrap', false],
    ['an arm that invokes a macro that writes none', 'chain_halt', false],
    ['an arm that cannot be read', 'leave_to', false],
  ])('says whether %s is known to write items', (_label, name, expected) => {
    expect(macroWritesItems(contracts.get(name), resolveKnown)).toBe(expected);
  });

  // One rule for every statement macro: items are assumed only where an arm is known to write them.
  it('does not assume items for a macro that is not known, or a standard one', () => {
    expect(macroWritesItems(undefined, resolveKnown)).toBe(false);
    expect(macroWritesItems(standardMacro('println'), resolveKnown)).toBe(false);
    expect(macroWritesItems({ rules: [] }, resolveKnown)).toBe(false);
    const unknown = (path: string) => (path === 'make_fn' ? undefined : resolveKnown(path));
    expect(macroWritesItems(contracts.get('pair_fn'), unknown)).toBe(false);
  });

  it.each(['include', 'std::include', '::core::include'])(
    'knows that a statement %s! writes items',
    (path) => {
      expect(statementWritesItems(path, () => undefined)).toBe(true);
    },
  );

  it.each(['debug_assert', 'log::info', 'wrap', 'quiet'])(
    'does not know that a statement %s! writes items',
    (path) => {
      expect(statementWritesItems(path, resolveKnown)).toBe(false);
    },
  );

  it('keeps a cached arm without the item fact as one not known to write items', () => {
    const { items: _items, ...cached } = (
      contracts.get('make_fn') as unknown as { rules: object[] }
    ).rules[0] as Record<string, unknown>;
    expect(macroWritesItems({ rules: [cached] } as unknown as MacroEvaluation, resolveKnown)).toBe(
      false,
    );
  });

  it.each([
    ['fn f() { let n = include!("value.rs"); }', false],
    ['fn f() -> i32 { include!("value.rs") }', false],
    ['fn f() { println!("{}", include!("value.rs")); }', false],
    ['fn f() { include!("items.rs"); }', true],
    ['fn f() { include! { "items.rs" } }', true],
    ['include!("items.rs");', true],
    ['mod sub { include!("items.rs"); }', true],
  ] as const)('accounts for the position of include! in %s', (source, items) => {
    emitRustScopeCaptures(source, 'src/lib.rs');
    expect(collectRustCaptureSideChannel('src/lib.rs')?.unexpandedItems ?? false).toBe(items);
  });

  // The facts the resolver reads: a statement of a block, with the block it stands in, and the
  // renaming of `std`, which only an `extern crate ... as std` does.
  it('records the invocations that are statements of a block, and the block of each', () => {
    const source =
      'fn f() {\n  make_fn!(helper);\n  let x = wrap!(1);\n  wrap!(2)\n}\nstatic S: i32 = wrap!(3);\n' +
      'fn g() {\n  make_fn! { helper }\n  wrap!(4)\n}\nfn h() {\n  wrap! { 5 }\n}';
    emitRustScopeCaptures(source, 'src/lib.rs');
    const facts = collectRustCaptureSideChannel('src/lib.rs');
    // Statements, braces included, but no trailing `wrap!(..)` without `;` and no initializer.
    expect(facts?.blockMacros).toEqual({
      '2:2': { path: 'make_fn', block: [1, 7, 5, 1] },
      '8:2': { path: 'make_fn', block: [7, 7, 10, 1] },
      '12:2': { path: 'wrap', block: [11, 7, 13, 1] },
    });
  });

  it.each([
    ['extern crate other as std;', true, true],
    ['extern crate other as r#std;', true, true],
    ['extern crate other as renamed;', false, false],
    ['extern crate std;', false, false],
    ['#![no_implicit_prelude]', false, true],
    ['#![cfg_attr(any(), no_implicit_prelude)]', false, false],
    ['#![cfg_attr(all(), no_implicit_prelude)]', false, true],
    // A module's macros are source the index reads; an extern crate's are not.
    ['#[macro_use] mod m {}', false, false],
    ['#[cfg_attr(unix, macro_use)] mod m {}', false, false],
    ['#[macro_use] extern crate other;', false, true],
    ['#[no_implicit_prelude] mod m {}', false, true],
    ['#[doc = "macro_use"] struct S;', false, false],
    ['// no_std and macro_use in a comment', false, false],
  ])(
    'reads %s as renaming a standard crate: %s, opaque macro prelude: %s',
    (source, renames, opaque) => {
      emitRustScopeCaptures(source + '\nfn f() { println!("{}", g()); }', 'src/lib.rs');
      const facts = collectRustCaptureSideChannel('src/lib.rs');
      const renamed = (facts?.externCrates ?? []).filter((item) => item.alias !== undefined);
      expect(renamed.length > 0).toBe(renames);
      expect(Boolean(facts?.uncertainPrelude)).toBe(opaque);
    },
  );

  // The facts of a file about the standard crates, each where rustc binds it.
  // `#[no_implicit_prelude] mod name;` is a fact of the declaring file: the module file cannot know.
  it.each([
    ['#[no_implicit_prelude] mod m;', [{ name: 'm', noImplicitPrelude: true }]],
    ['#[allow(unused)] #[no_implicit_prelude] mod m;', [{ name: 'm', noImplicitPrelude: true }]],
    ['mod m;', [{ name: 'm' }]],
  ])('records the module declarations of %s', (source, expected) => {
    emitRustScopeCaptures(source + '\nfn f() { println!("{}", g()); }', 'src/lib.rs');
    const mods = (collectRustCaptureSideChannel('src/lib.rs')?.mods ?? []).map((mod) => ({
      name: mod.name,
      ...(mod.noImplicitPrelude && { noImplicitPrelude: true }),
    }));
    expect(mods).toEqual(expected);
  });

  it.each([
    ['extern crate other as core;', { externCrates: [{ name: 'other', alias: 'core' }] }],
    ['extern crate r#other as r#core;', { externCrates: [{ name: 'other', alias: 'core' }] }],
    ['extern crate r#std;', { externCrates: [{ name: 'std' }] }],
    [
      'extern crate std;\nextern crate alloc;',
      { externCrates: [{ name: 'std' }, { name: 'alloc' }] },
    ],
    ['extern crate other as x;', {}],
    [
      'mod m { extern crate other as std; }',
      { externCrates: [{ name: 'other', alias: 'std', scope: [1, 6, 1, 36] }] },
    ],
    ['#![no_implicit_prelude]', { noImplicitPrelude: true }],
    ['#![cfg_attr(any(), no_implicit_prelude)]', {}],
    ['#![cfg_attr(unix, cfg(false), no_implicit_prelude)]', {}],
    ['#![cfg_attr(unix, no_implicit_prelude, cfg(false))]', {}],
    ['#![cfg_attr(unix, cfg(true), no_implicit_prelude)]', { noImplicitPrelude: true }],
    ['#![cfg_attr(all(), no_implicit_prelude)]', { noImplicitPrelude: true }],
    ['#[cfg_attr(any(), no_implicit_prelude)] mod m {}', {}],
    ['#[cfg_attr(all(), cfg(any()), no_implicit_prelude)] mod m {}', {}],
    ['#[cfg_attr(all(), no_implicit_prelude, cfg_attr(all(), cfg(any())))] mod m {}', {}],
    ['#![cfg_attr(all(), cfg(all()), no_implicit_prelude)]', { noImplicitPrelude: true }],
    ['#![cfg_attr(all(), cfg_attr(any(), no_std))]', {}],
    ['#![no_std]', { noStd: true }],
    ['#[no_implicit_prelude] mod m {}', { noImplicitPreludeScopes: [[1, 23, 1, 31]] }],
    ['mod m { #![no_implicit_prelude] }', { noImplicitPreludeScopes: [[1, 6, 1, 33]] }],
    ['#[no_implicit_prelude] mod m;', {}],
    [
      '#[no_implicit_prelude] #[allow(unused)] mod m { mod n {} }',
      { noImplicitPreludeScopes: [[1, 40, 1, 58]] },
    ],
    ['#[doc = "no_std"] struct S;', {}],
  ])('records the standard-crate facts of %s', (source, expected) => {
    emitRustScopeCaptures(source + '\nfn f() { println!("{}", g()); }', 'src/lib.rs');
    const facts = collectRustCaptureSideChannel('src/lib.rs');
    expect({
      ...(facts?.externCrates && { externCrates: facts.externCrates }),
      ...(facts?.noImplicitPrelude && { noImplicitPrelude: true }),
      ...(facts?.noImplicitPreludeScopes && {
        noImplicitPreludeScopes: facts.noImplicitPreludeScopes,
      }),
      ...(facts?.noStd && { noStd: true }),
    }).toEqual(expected);
  });

  it('drops a method call on a closure parameter but keeps the call around it', () => {
    expect(calls('assert!(all(|item| item.ready()));')).toEqual(['all(|item| item.ready())']);
  });

  it('keeps the scrutinee of matches! and drops its pattern', () => {
    expect(calls('let hit = matches!(classify(x), Kind::Leaf(depth));')).toEqual(['classify(x)']);
  });

  // node-tree-sitter reports UTF-16 code-unit indices (the unit of a JavaScript
  // string), not UTF-8 bytes, so text before the top-level comma cannot shift
  // the cut. Each case holds an accented identifier, a string, an emoji and CJK.
  it.each([
    [
      'a Unicode string before the comma of matches!',
      'let hit = matches!(classify_é("é😀日本語"), Kind::Ünï(_));',
      ['classify_é("é😀日本語")'],
    ],
    [
      'a Unicode-leading pattern after the comma of matches!',
      'let hit = matches!(classify("日本語"), Ünï(_));',
      ['classify("日本語")'],
    ],
    [
      'Unicode text on the line before matches!',
      '// héllo 😀 日本語\nlet hit = matches!(classify("😀"), Kind::Leaf(_));',
      ['classify("😀")'],
    ],
    [
      'Unicode text between the arguments of an ordinary macro',
      'println!("é😀 {} 日本語 {}", first(), second());',
      ['first()', 'second()'],
    ],
    [
      'Unicode text inside an argument of a custom macro',
      'custom!(first(), classify_é("日本語😀é"));',
      ['classify_é("日本語😀é")', 'first()'],
    ],
  ])('places the calls around %s', (_label, body, expected) => {
    expect(calls(body)).toEqual(expected);
  });

  // The synthesized range slices the source at exactly the call's text, wherever the call stands in
  // the tokens: the first line (the wrapper the argument is parsed in replaces the delimiter, it adds
  // no column), a later line, after multi-byte text, in a nested macro, in each delimiter.
  it.each([
    ['the first line', 'fn c() { println!("{}", helper(1)); }', ['helper(1)']],
    ['right after the delimiter', 'fn c() { dbg!(h(9)); }', ['h(9)']],
    ['a later line', 'fn c() {\n    println!("{}",\n        helper(2));\n}', ['helper(2)']],
    ['after multi-byte text', 'fn c() { println!("é😀日本語 {}", helper(3)); }', ['helper(3)']],
    ['a nested macro', 'fn c() { println!("{}", format!("{}", inner(4))); }', ['inner(4)']],
    ['brackets', 'fn c() { let v = vec![f(5)]; }', ['f(5)']],
    ['braces', 'fn c() { wrap!{ f(6) }; }', ['f(6)']],
    ['an indented line', '    fn c() { assert_eq!(a(12), 1); }', ['a(12)']],
    ['a matches! guard', 'fn c() { matches!(k(11), Some(_) if g(13)); }', ['k(11)', 'g(13)']],
  ])('places the calls at exactly their text: %s', (_label, source, expected) => {
    const names = callMatches(source).map((match) => {
      const anchor = CALL_TAGS.map((tag) => match[tag]).find((capture) => capture !== undefined);
      const name = match['@reference.name'];
      if (!anchor || !name) throw new Error('a synthesized call without an anchor or a name');
      expect(textAt(source, anchor.range)).toContain(textAt(source, name.range));
      return textAt(source, anchor.range);
    });
    expect(names.sort(compareCodeUnits)).toEqual([...expected].sort(compareCodeUnits));
  });

  it('records each comma as a string index, not a byte offset', () => {
    emitRustScopeCaptures(
      'fn caller() { matches!(classify_é("é😀日本語"), Kind::Ünï(_)); }',
      'src/lib.rs',
    );
    const [input] = Object.values(collectRustCaptureSideChannel('src/lib.rs')?.invocations ?? {});
    const comma = input.commas?.[0] ?? -1;
    const before = input.tokens.slice(0, comma);
    expect(input.tokens.charAt(comma)).toBe(',');
    expect(before).toBe('(classify_é("é😀日本語")');
    expect(Buffer.byteLength(before)).toBeGreaterThan(before.length);
  });

  it('keeps calls around a closure without attributing its body to the caller', () => {
    expect(calls('assert!(rows().iter().all(|row| check(row)));')).toEqual([
      'rows()',
      'rows().iter()',
      'rows().iter().all(|row| check(row))',
    ]);
  });

  it('positions calls in the file, across lines and after non-ASCII text', () => {
    const source = [
      'fn caller() {',
      '    g_printerr!("héllo ✓ {}", same_line(),',
      '        next_line(',
      '            nested_line()),',
      '    );',
      '    outer!("é", inner!("✓", innermost()));',
      '}',
    ].join('\n');
    const ranges = Object.fromEntries(
      callMatches(source).map((match) => {
        const name = match['@reference.name']!;
        expect(textAt(source, name.range)).toBe(name.text);
        return [name.text, match['@reference.call.free']!.range];
      }),
    );
    expect(ranges).toEqual({
      same_line: { startLine: 2, startCol: 30, endLine: 2, endCol: 41 },
      next_line: { startLine: 3, startCol: 8, endLine: 4, endCol: 26 },
      nested_line: { startLine: 4, startCol: 12, endLine: 4, endCol: 25 },
      innermost: { startLine: 6, startCol: 28, endLine: 6, endCol: 39 },
    });
  });

  it('records arity and the receiver like any other call', () => {
    const [match] = callMatches('fn caller() { println!("{}", self.repo.load(1, 2)); }');
    expect(match!['@reference.receiver']!.text).toBe('self.repo');
    expect(match!['@reference.name']!.text).toBe('load');
    expect(match!['@reference.arity']!.text).toBe('2');
  });

  it('stops re-parsing past the nesting limit', () => {
    const nest = (depth: number): string =>
      depth === 0 ? 'bottom()' : `wrap!([${nest(depth - 1)}])`;
    expect(calls(`${nest(8)};`)).toEqual(['bottom()']);
    expect(calls(`${nest(9)};`)).toEqual([]);
  });
});

// The table of standard macros (test/helpers/rust-standard-macro-rows.ts) against the source's table
// and against what the synthesis does with each macro. rustc's behaviour for each row is asserted
// by the fixture crate `std-macros` in the integration suite.
describe('the standard macro table', () => {
  const ROWS = STANDARD_MACRO_ROWS.map((row) => [row.name, row] as const);
  const CRATES = ['std', 'core', 'alloc'] as const;

  it('states why an index and rustc differ, and only then', () => {
    for (const row of STANDARD_MACRO_ROWS)
      for (const { runs, linked, why } of row.cases)
        expect(runs === linked || (why ?? '').length > 0).toBe(true);
  });

  // The claim of the table is the probe: a stable macro of the probe list without a row fails here.
  it('has a row for every stable macro of the probe list, and only for those', () => {
    const rows = STANDARD_MACRO_ROWS.map((row) => row.name).sort(compareCodeUnits);
    expect(rows).toEqual([...STANDARD_MACRO_PROBE.stable].sort(compareCodeUnits));
    const unstableOrAbsent = new Set<string>([
      ...STANDARD_MACRO_PROBE.unstable,
      ...STANDARD_MACRO_PROBE.absent,
    ]);
    expect(rows.filter((name) => unstableOrAbsent.has(name))).toEqual([]);
  });

  it('lists exactly the macros the source knows, and none that rustc rejects', () => {
    expect([...standardMacroNames()].sort(compareCodeUnits)).toEqual(
      STANDARD_MACRO_ROWS.map((row) => row.name).sort(compareCodeUnits),
    );
    const probed = [...STANDARD_MACRO_PROBE.unstable, ...STANDARD_MACRO_PROBE.absent];
    for (const name of probed) expect(standardMacroFacts(name)).toBeUndefined();
  });

  it.each(ROWS)('%s: facts of the source are the facts of the row', (name, row) => {
    const facts = standardMacroFacts(name);
    expect([...(facts?.crates ?? [])].sort(compareCodeUnits)).toEqual(
      [...row.crates].sort(compareCodeUnits),
    );
    expect(facts?.arguments).toBe(row.arguments);
    expect(facts?.assertion).toBe(row.assertion);
    expect(facts?.diverges === true).toBe(row.diverges === true);
    expect(facts?.items === true).toBe(row.items === true);
    expect(facts?.module).toBe(row.module);
    expect(facts?.root === true).toBe(row.root === true);
  });

  // `core::println!` and `alloc::dbg!` are E0433 under rustc: a crate names only what it exports.
  it.each(ROWS)('%s: each crate names it only if it exports it', (name, row) => {
    for (const crate of CRATES)
      expect(standardMacroAt(name, crate, row.module) !== undefined).toBe(
        row.crates.includes(crate),
      );
    const elsewhere = row.module === undefined ? 'nowhere' : undefined;
    expect(standardMacroAt(name, 'std', elsewhere) !== undefined).toBe(
      row.root === true && elsewhere === undefined,
    );
  });

  function invocation(name: string, row: (typeof STANDARD_MACRO_ROWS)[number]): string {
    const written = name === 'try' ? 'r#try' : name;
    const path = row.module === undefined ? written : `std::${row.module}::${written}`;
    if (name === 'write' || name === 'writeln') return `${path}!(sink, "{}", first())`;
    if (row.assertion === 'equal' || row.assertion === 'unequal') return `${path}!(first(), 1)`;
    if (row.arguments === 'first') return `${path}!(first(), _)`;
    if (row.arguments === 'operands') return `${path}!("template", in(reg) first())`;
    const formatted = new Set(['print', 'println', 'eprint', 'eprintln', 'format', 'format_args']);
    const diverging = row.diverges === true;
    return formatted.has(name) || diverging ? `${path}!("{}", first())` : `${path}!(first())`;
  }

  it.each(ROWS)('%s: the calls in its arguments are read as the row says', (name, row) => {
    const expected = row.arguments === 'none' ? [] : ['first()'];
    expect(calls(`${invocation(name, row)};`)).toEqual(expected);
  });

  it.each(ROWS.filter(([, row]) => row.items === undefined))(
    '%s: a statement after it is evaluated unless it diverges',
    (name, row) => {
      const after = row.diverges === true ? [] : ['second()'];
      const inner = row.arguments === 'none' ? [] : ['first()'];
      expect(calls(`wrap!({ ${invocation(name, row)}; second() });`)).toEqual([...inner, ...after]);
    },
  );

  it.each(ROWS)('%s: writes items exactly where the row says', (name, row) => {
    expect(
      statementWritesItems(
        row.module === undefined ? name : `std::${row.module}::${name}`,
        resolveKnown,
      ),
    ).toBe(row.items === true);
  });

  it.each([
    ['core::assert!(first() > 0);', ['first()']],
    ['core::assert_eq!(first(), 1);', ['first()']],
    ['::core::matches!(first(), _);', ['first()']],
    ['core::write!(sink, "{}", first());', ['first()']],
    ['alloc::vec![first()];', ['first()']],
    ['alloc::format!("{}", first());', ['first()']],
    ['::alloc::format!("{}", first());', ['first()']],
    ['std::vec![first()];', ['first()']],
    ['::std::debug_assert!(first());', ['first()']],
    ['core::debug_assert_eq!(first(), 1);', ['first()']],
    ['debug_assert!(first(), "{}", second());', ['first()', 'second()']],
    ['debug_assert!(true, "{}", second());', []],
    ['debug_assert_ne!(1, 2, "{}", second());', []],
    // Not exported by that crate (rustc E0433): no macro, so nothing is evaluated.
    ['core::println!("{}", first());', []],
    ['alloc::println!("{}", first());', []],
    ['core::dbg!(first());', []],
    ['core::vec![first()];', []],
    ['core::format!("{}", first());', []],
    ['alloc::assert!(first());', []],
    ['std::task::ready!(first());', ['first()']],
    ['core::pin::pin!(first());', ['first()']],
    ['std::pin::ready!(first());', []],
    // The expressions of the operands of asm!, wherever they stand; the rest holds none.
    [
      'std::arch::asm!("{0} {1}", in(reg) first(), inout(reg) second() => *third(), x = in(reg) fourth(), const konst(), sym foo::bar, options(nomem), clobber_abi("C"));',
      ['first()', 'fourth()', 'konst()', 'second()', 'third()'],
    ],
    ['core::arch::asm!("nop", out(reg) *place(1), lateout(reg) _);', ['place(1)']],
    ['core::arch::asm!("/* {0} */", label { first(); second(); });', ['first()', 'second()']],
    ['core::arch::asm!("/* {to} */", to = label { helper(); });', ['helper()']],
    ['core::arch::asm!("nop", options(nomem), clobber_abi("C"));', []],
    ['core::arch::global_asm!(".text", const konst(), sym foo);', ['konst()']],
    ['core::arch::naked_asm!("ret", const konst());', ['konst()']],
    ['std::arch::asm!("ud2", options(noreturn));', []],
  ])('reads the path in %s', (body, expected) => {
    expect(calls(body)).toEqual(expected);
  });
});
