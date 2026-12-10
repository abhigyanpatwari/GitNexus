#![allow(dead_code, unused_macros)]
mod macros;

use std::fmt::Write;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::task::{Context, Poll, RawWaker, RawWakerVTable, Waker};
use crate::take as imported_forward;

fn before_local_format() -> String {
    let value = format!("{}", helper());
    macro_rules! format { ($($token:tt)*) => { "later" } }
    value
}
fn helper() -> i32 { 7 }
fn condition() -> bool { true }
fn actual() -> i32 { 42 }
fn decoy() -> i32 { 99 }

macro_rules! forward { ($e:expr) => { $e } }
macro_rules! discard { ($e:expr) => { 19 } }
macro_rules! redirect { ($e:expr) => { actual() } }
macro_rules! custom { ($first:block, $second:expr) => {{ $first; $second }} }
macro_rules! select { (skip, $v:expr) => { 0 }; (keep, $v:expr) => { $v + 1 } }
macro_rules! quoted { ($e:expr) => { stringify!($e) } }
macro_rules! output { ($($tokens:tt)*) => { ::std::eprintln!($($tokens)*) } }

macro_rules! chain { ($e:expr) => { forward!($e) } }
macro_rules! log_value { ($e:expr) => { std::eprintln!("{}", $e) } }
macro_rules! second { ($a:expr, $b:expr) => { $b } }
macro_rules! delayed { ($e:expr) => { || $e } }
macro_rules! maybe_comma { ($e:expr $(,)?) => { $e } }
// The `ident` fragment accepts the keyword `true`, so rustc selects the first arm.
macro_rules! by_kind {
    ($i:ident, $e:expr) => { 0 };
    ($x:expr, $e:expr) => { $e };
}
fn via_chain() -> i32 { chain!(helper()) }
fn via_log_value() { log_value!(helper()); }
fn via_second() -> i32 { second!(decoy(), helper()) }
fn via_delayed() { let _f = delayed!(helper()); }
fn via_cfg() -> i32 { forward!({ #[cfg(any())] helper(); 0 }) }
fn via_comma() -> i32 { maybe_comma!(helper(),) }
fn via_ident() -> i32 { by_kind!(true, helper()) }
fn via_nonident() -> i32 { by_kind!(1, helper()) }
fn via_deferred_argument() { let _f = forward!(|| helper()); }
fn defer<F: Fn() -> i32>(_f: F) -> i32 { 0 }
fn run_now<F: Fn() -> i32>(f: F) -> i32 { f() }
fn via_closure_argument() -> i32 { forward!(defer(|| helper())) }
fn via_closure_called() -> i32 { forward!(run_now(|| helper())) }
fn spawn_unused<F: Future>(_f: F) -> i32 { 0 }
fn via_async_argument() -> i32 { forward!(spawn_unused(async { helper() })) }
fn via_nested_item_argument() -> i32 { forward!({ fn inner() -> i32 { helper() } 0 }) }
fn via_closure_in_block_argument() -> i32 { forward!({ let _f = || helper(); 0 }) }
fn via_nested_macro_in_closure() -> i32 { forward!(defer(|| forward!(helper()))) }
fn via_move_closure_argument() -> i32 { forward!(defer(move || { decoy(); helper() })) }
fn via_diagnostic() {
    assert!(true, "{}", helper()); assert_eq!(7, 7, "{}", helper()); assert_ne!(1, 2, "{}", helper());
}
fn via_failed_assert() { assert!(false, "{}", helper()); }
fn via_failed_assert_eq() { assert_eq!(1, 2, "{}", helper()); }
fn via_failed_assert_ne() { assert_ne!(1, 1, "{}", helper()); }
fn via_assert_message() { assert!(condition(), "{}", helper()); }
async fn async_helper() -> i32 { 7 }
async fn via_await() -> i32 { forward!(async_helper().await) }
async fn via_discarded_await() -> i32 { discard!(async_helper().await) }
fn via_break() { loop { forward!({ helper(); break; }); } }
fn via_continue() { for _ in 0..1 { forward!({ helper(); continue; }); } }
fn after_break() { loop { forward!({ break; decoy() }); } }
fn after_continue() { for _ in 0..1 { forward!({ continue; decoy() }); } }
fn via_break_value() -> i32 { loop { forward!(break helper()); } }
fn via_labeled_break() -> i32 { forward!({ 'done: { break 'done; } helper() }) }
fn via_inner_loop_break() -> i32 { forward!({ loop { break; } helper() }) }
fn via_labeled_maybe(take: bool) -> i32 { forward!({ 'a: { if take { break 'a; } return 1; } helper() }) }
fn after_labeled_return() -> i32 { forward!({ 'done: { return 1; } decoy() }) }
fn after_labeled_continue() { 'outer: for _ in 0..1 { forward!({ 'a: { continue 'outer; } decoy() }); } }
macro_rules! awaited { ($e:expr) => { $e.await } }
async fn via_transcriber_await() -> i32 { awaited!(async_helper()) }
fn via_branch() -> i32 { forward!(if false { helper() } else { 0 }) }
macro_rules! give { ($e:expr) => { return $e }; }
macro_rules! leave { ($e:expr) => {{ return 3; $e }}; }
fn via_conditional(take: bool) -> i32 { forward!(if take { helper() } else { decoy() }) }
fn via_match(take: bool) -> i32 { forward!(match take { true => helper(), false => decoy() }) }
// A guard is part of its arm's pattern: it runs when the pattern matches, and rustc skips an
// arm (guard included) that an earlier irrefutable arm already took. `if false` rules a body out.
fn guard_call() -> i32 { forward!(match 7 { k if k == helper() => 1, _ => 0 }) } // 1
fn guard_skipped_arm() -> i32 { forward!(match 7 { _ => 0, k if k == helper() => 1 }) } // 0: helper does not run
fn guard_false_body() -> i32 { forward!(match true { _ if false => decoy(), true => helper(), false => 5 }) } // 7
fn guard_false_then_wildcard() -> i32 { forward!(match 3 { _ if false => decoy(), _ => helper() }) } // 7
fn guard_after_wildcard() -> i32 { forward!(match true { _ => helper(), true => decoy() }) } // 7
fn plain_guard() -> i32 { match 7 { k if k == helper() => 1, _ => 0 } } // 1, the same guard outside a macro
fn guard_unknown_then_true() -> i32 { forward!(match true { _ if condition() => decoy(), true => helper(), false => 5 }) } // 99
fn via_return() -> i32 { give!(helper()) }
fn via_early_exit() -> i32 { leave!(decoy()) }
fn via_known_exit() -> i32 { forward!({ if true { return 11; } helper() }) }
fn via_optional_exit(take: bool) -> i32 { forward!({ if take { return 11; } helper() }) }
fn cfg_branches(take: bool) -> i32 {
    if take { forward!({ /* cfg_keep */ helper() }) } else { discard!({ /* cfg_drop */ helper() }) }
}
fn via_short_circuit() -> bool { forward!(false && condition()) }
fn before_redefinition() {
    println!("{}", helper());
    macro_rules! println { ($($t:tt)*) => { 0 } }
    let _ = println!("{}", decoy());
}
fn via_println() { println!("{}", helper()); }
fn via_print() { print!("{}", helper()); }
fn via_eprintln() { eprintln!("{}", helper()); }
fn via_eprint() { eprint!("{}", helper()); }
fn via_format() -> String { format!("{}", helper()) }
fn via_write() { let mut buf = String::new(); write!(buf, "{}", helper()).unwrap(); }
fn via_writeln() { let mut buf = String::new(); writeln!(buf, "{}", helper()).unwrap(); }
fn via_panic() { panic!("{}", helper()); }
fn via_assert() { assert!(condition()); }
fn via_assert_eq() { assert_eq!(helper(), 7); }
fn via_assert_ne() { assert_ne!(helper(), 8); }
fn via_vec() -> Vec<i32> { vec![helper(); 1] }
fn via_dbg() -> i32 { dbg!(helper()) }
fn via_matches() -> bool { matches!(helper(), 7) }
// matches! ends its first argument at the comma that ends the expression: one inside a tuple is
// nested, one inside the generic arguments of a turbofish or a qualified path is not (main asserts).
trait Pair<A, B> { fn make(v: i32) -> Option<i32>; }
impl Pair<u8, u16> for () { fn make(v: i32) -> Option<i32> { Some(v) } }
fn pair<A, B>(v: i32) -> Option<i32> { Some(v) }
fn via_matches_tuple() -> bool { matches!((helper(), 1), (7, _)) }
fn via_matches_turbofish() -> bool { matches!(pair::<u8, u16>(helper()), Some(7)) }
fn via_matches_qualified() -> bool { matches!(<() as Pair<u8, u16>>::make(helper()), Some(7)) }
// `..` is the full range, a valid argument: a call that takes it is a call (a rest is a pattern
// only in the target of an assignment).
// The guard of matches! calls what its pattern does not bind: a path segment, a field renamed in the
// pattern; a shorthand field, a binding and an `@` binding are values the guard calls (main asserts).
enum GuardShape { Circle(i32) }
impl GuardShape { fn check() -> bool { counted() > 0 } }
struct GuardPoint { gx: fn() -> bool }
fn gx() -> bool { counted() > 0 }
fn guard_name() -> bool { counted() > 0 }
fn guard_path_segment() { let _ = matches!(GuardShape::Circle(1), GuardShape::Circle(r) if r > 0 && GuardShape::check()); } // 1
fn guard_field_renamed() { let p = GuardPoint { gx: || false }; let _ = matches!(p, GuardPoint { gx: other } if gx()); } // 1
fn guard_field_shorthand() { let p = GuardPoint { gx: || false }; let _ = matches!(p, GuardPoint { gx } if gx()); } // 0
fn guard_binding() { let _ = matches!(Some(|| false), Some(guard_name) if guard_name()); } // 0
fn guard_at_binding() { let _ = matches!(|| false, guard_name @ _ if guard_name()); } // 0
// The closure of a macro argument is no scope of the graph (the tokens are not parsed as one), so the
// calls inside its body join no block: only the calls around it do (main asserts the counts).
fn check_item(_: &i32) -> bool { counted() > 0 }
fn make_with<F: Fn() -> i32>(f: F) -> i32 { let _ = f; 0 }
fn closure_body_call() -> i32 { counted() }
fn closure_all_in_assert() { let items = [1]; assert!(items.iter().all(|x| check_item(x))); } // 1: `all` calls the closure
fn closure_in_vec() { let _ = vec![make_with(|| closure_body_call())]; } // 0: `make_with` never calls it
fn consume_range<T>(_: T) -> i32 { 1 }
fn via_matches_range() -> bool { matches!(consume_range(..), 1) }
fn via_assert_range() { assert!(consume_range(..) == 1); }
fn via_vec_range() -> Vec<i32> { vec![consume_range(..)] }
fn via_matches_guard() -> bool { matches!(pair::<u8, u16>(helper()), Some(v) if v == 7) }
fn via_forward() -> i32 { forward!(helper()) }
fn via_import() -> i32 { imported_forward!(helper()) }
fn via_path() -> i32 { crate::take!(helper()) }
fn via_output() { output!("{}", helper()); }
fn via_discard() -> i32 { discard!(helper()) }
fn via_redirect() -> i32 { redirect!(helper()) }
fn via_quote() -> &'static str { quoted!(helper()) }
fn via_skip() -> i32 { select!(skip, helper()) }
fn via_keep() -> i32 { select!(keep, helper()) }
fn sibling() -> i32 { custom!({ let helper = 1; let _ = helper; }, helper()) }
fn before_binding() -> i32 { forward!({ let n = helper(); let helper = 1; n + helper }) }
fn active_binding() -> i32 { forward!({ let helper = || 9; helper() }) }
fn nested_discard() { println!("{}", discard!(helper())); }
fn shadow_in_argument() -> i32 {
    forward!({ macro_rules! dbg { ($e:expr) => { 3 } } dbg!(helper()) })
}
mod local_shadow {
    macro_rules! println { ($($t:tt)*) => { 23 } }
    pub fn via_shadow() -> i32 { println!("{}", super::helper()) }
}
mod standard_alias {
    use std::println as display;
    pub fn via_std_alias() { display!("{}", super::helper()); }
}
mod std_shadow {
    mod std { pub use crate::erase_local as println; }
    pub fn via_fake_std() -> i32 { std::println!(super::helper()) }
    pub fn via_absolute_std() { ::std::println!("{}", super::helper()); }
    pub fn via_absolute_wrapper() { output!("{}", super::helper()); }
}
mod named_import {
    use crate::erase_local as print;
    pub fn via_named_shadow() -> i32 { print!(super::helper()) }
}
mod external {
    use opaque::erase as dbg;
    pub fn via_proc() -> i32 { opaque::erase!(super::helper()) }
    pub fn via_proc_import() -> i32 { dbg!(super::helper()) }
}
// A block-scoped `use` shadows an import of the same name in an outer scope,
// so the innermost import of `pick` decides whether the argument is evaluated.
mod import_erases {
    use crate::erase_local as pick;
    pub fn via_outer_import() -> i32 { pick!(super::helper()) }
    pub fn via_inner_import() -> i32 { use crate::take as pick; pick!(super::helper()) }
    pub fn via_nested_block() -> i32 { use crate::take as pick; { pick!(super::helper()) } }
}
mod import_std {
    use std::println as pick;
    pub fn via_inner_user() -> i32 { use crate::erase_local as pick; pick!(super::helper()) }
}
mod import_takes {
    use crate::take as pick;
    pub fn via_inner_erase() -> i32 { use crate::erase_local as pick; pick!(super::helper()) }
}
mod exporters { pub(crate) use crate::erase_local as pick; }
mod import_same_scope {
    use crate::take as pick;
    use crate::exporters::*;
    pub fn via_same_scope_glob() -> i32 { pick!(super::helper()) }
}
mod glob {
    mod names { pub use opaque::erase as vec; }
    use names::*;
    pub fn via_glob() -> i32 { self::vec![super::helper()] }
}
struct MmapChoice;
impl MmapChoice { fn open(_: &str) -> i32 { 17 } }
fn via_external_path() { let _ = forward!(std::fs::File::open("missing")); }
fn direct_external_path() { let _ = std::fs::File::open("missing"); }
fn direct_local_path() -> i32 { MmapChoice::open("x") }

// A loop body in a macro argument is run by the macro as the loop runs it:
// `for` and `while` zero or more times, `loop` at least once. Each function
// below states in a comment how often rustc runs `counted`; main checks it.
static COUNTED: AtomicUsize = AtomicUsize::new(0);
fn counted() -> i32 { COUNTED.fetch_add(1, Ordering::SeqCst); 7 }
fn runs(f: fn()) -> usize { let before = COUNTED.load(Ordering::SeqCst); f(); COUNTED.load(Ordering::SeqCst) - before }
macro_rules! each { ($it:expr, $body:expr) => { for _ in $it { $body; } } }
fn loop_for_body() { forward!(for _ in 0..2 { counted(); }) } // 2
fn loop_for_iterable() { forward!(for _ in [counted()] {}) } // 1
fn loop_for_empty() { forward!(for _ in [] as [i32; 0] { counted(); }) } // 0, yet linked: iteration counts are not evaluated
fn loop_while_body() { let mut i = 0; forward!(while i < 2 { counted(); i += 1; }) } // 2
fn loop_while_condition() { forward!(while counted() < 0 {}) } // 1
fn loop_while_let() { let mut it = [1, 2].into_iter(); forward!(while let Some(_) = it.next() { counted(); }) } // 2
fn loop_if_let() { forward!(if let Some(_) = Some(counted()) {}) } // 1
fn loop_until_break() { forward!(loop { counted(); break; }) } // 1
fn loop_break_value() { let _ = forward!(loop { break counted(); }); } // 1
fn loop_labeled() { forward!('outer: loop { loop { counted(); break 'outer; } }) } // 1
fn loop_in_transcriber() { each!([1, 2], counted()) } // 2
fn loop_after_break() { forward!(loop { break; counted(); }) } // 0
fn loop_while_false() { forward!(while false { counted(); }) } // 0
fn loop_closure_body() { forward!(loop { let _f = || counted(); break; }) } // 0
fn loop_after_endless() { forward!({ loop { return; } counted(); }) } // 0
// A `break` leaves the innermost loop it sits in, or the loop its label names. A closure or a
// nested fn is not part of the loop around it: a `break` there would belong to a loop of its own.
fn loop_inner_break_then_call() { forward!(loop { loop { break; } counted(); break; }) } // 1
fn loop_labeled_break_leaves_outer() { forward!({ 'outer: loop { loop { break 'outer; } } counted(); }) } // 1
fn loop_labeled_break_inside_labeled() { forward!({ 'a: loop { 'b: loop { break 'a; } } counted(); }) } // 1
fn loop_inner_break_stays_inside() { forward!({ loop { loop { break; } return; } counted(); }) } // 0
fn loop_inner_labeled_break_stays_inside() { forward!({ 'a: loop { 'b: loop { break 'b; } return; } counted(); }) } // 0
fn loop_inner_while_break_stays_inside() { forward!({ loop { while true { break; } return; } counted(); }) } // 0
fn loop_inner_for_break_stays_inside() { forward!({ loop { for _ in 0..2 { break; } return; } counted(); }) } // 0
// A label that a nearer construct declares again is that construct's: the `break` inside it does not
// leave the outer one (rustc warns about the shadowing; main asserts the counts). A break inside a
// closure cannot name a label outside it (E0767), so no row has one.
fn label_shadow_loop() { forward!({ 'a: loop { 'a: loop { break 'a; } return; } counted(); }) } // 0
fn label_shadow_block() { forward!({ 'a: { return; 'a: { break 'a; } } counted(); }) } // 0
fn label_shadow_loop_block() { forward!({ 'a: loop { 'a: { break 'a; } return; } counted(); }) } // 0
fn label_shadow_unlabeled() { forward!({ 'a: loop { 'a: loop { break; } return; } counted(); }) } // 0
fn label_outer_from_inner() { forward!({ 'a: loop { 'b: loop { break 'a; } } counted(); }) } // 1
fn label_outer_block_from_inner() { forward!({ 'a: { 'b: { break 'a; } } counted(); }) } // 1
fn label_endless_loop() { forward!({ 'a: loop { 'a: loop { break 'a; } } counted(); }) } // never ends
fn label_endless_continue() { forward!({ 'a: loop { 'a: loop { continue 'a; } } counted(); }) } // never ends
fn label_endless_block() { forward!({ 'a: loop { 'a: { break 'a; } } counted(); }) } // never ends
fn loop_closure_break_stays_inside() { forward!({ loop { let _f = || { loop { break; } }; return; } counted(); }) } // 0
fn loop_nested_fn_break_stays_inside() { forward!({ loop { fn inner() { loop { break; } } inner(); return; } counted(); }) } // 0
fn loop_async_break_stays_inside() { forward!({ loop { let _f = async { loop { break; } }; return; } counted(); }) } // 0

// A macro in a loop body can leave the loop only if its expansion holds a `break` that targets
// it: the transcriber writes an unlabeled one (a label is hygienic and cannot name the caller's),
// or an argument it evaluates does. The loops that must not end leave by `return` or by a panic.
macro_rules! halt { () => { break } }
macro_rules! chain_halt { () => { halt!() } }
macro_rules! noop { () => { 0 } }
macro_rules! spin_once { () => { loop { break; } } }
macro_rules! labeled_own { () => { 'own: loop { break 'own; } } }
macro_rules! leave_to { ($l:lifetime) => { break $l } }
fn loop_macro_break() { forward!({ loop { halt!(); } counted(); }) } // 1
fn loop_macro_chain_break() { forward!({ loop { chain_halt!(); } counted(); }) } // 1
fn loop_macro_arg_break() { forward!({ loop { forward!(break); } counted(); }) } // 1
fn loop_macro_std_arg_break() { forward!({ loop { println!("{}", { break; 1 }); } counted(); }) } // 1
fn loop_macro_labeled_arg_break() { forward!({ 'outer: loop { loop { forward!(break 'outer); } } counted(); }) } // 1
fn loop_macro_lifetime() { forward!({ 'outer: loop { loop { leave_to!('outer); } } counted(); }) } // 1: the label names the caller's loop
fn loop_macro_proc_break() { forward!({ loop { opaque::halt_loop!(); } counted(); }) } // 1: a proc macro the index cannot read may break
fn loop_macro_absolute_println() { forward!({ loop { ::std::println!("x"); return; } counted(); }) } // 0
fn loop_macro_println() { forward!({ loop { println!("x"); return; } counted(); }) } // 0
fn loop_macro_format() { forward!({ loop { let _ = format!("x"); return; } counted(); }) } // 0
fn loop_macro_vec() { forward!({ loop { let _ = vec![1]; return; } counted(); }) } // 0
fn loop_macro_assert() { forward!({ loop { assert!(true); return; } counted(); }) } // 0
fn loop_macro_noop() { forward!({ loop { noop!(); return; } counted(); }) } // 0
fn loop_macro_own_loop() { forward!({ loop { spin_once!(); return; } counted(); }) } // 0
fn loop_macro_labeled_own() { forward!({ loop { labeled_own!(); return; } counted(); }) } // 0
fn loop_macro_return() { forward!({ loop { give!(()); } counted(); }) } // 0
fn loop_macro_nested_break() { forward!({ loop { loop { halt!(); } return; } counted(); }) } // 0: halt! leaves the inner loop
fn loop_macro_panic() { forward!({ loop { panic!("x"); } counted(); }) } // 0, panics
fn loop_macro_unreachable() { forward!({ loop { unreachable!(); } counted(); }) } // 0, panics
fn after_panic() { forward!({ panic!("x"); counted(); }) } // 0, panics
fn after_unreachable() { forward!({ unreachable!(); counted(); }) } // 0, panics
// A statement whose value diverges ends the sequence as `return` does: a `let` initializer, an
// argument of a call, an element of a tuple. A `let ... else` diverges only in its else block.
fn after_let_return() { forward!({ let _ = { return; }; counted() }); } // 0
fn after_let_panic() { forward!({ let _x: i32 = panic!("x"); counted() }); } // 0, panics
fn after_call_argument_return() { forward!({ drop(return); counted() }); } // 0
fn after_tuple_return() { forward!({ let _t = (return, 1); counted() }); } // 0
fn let_else_keeps() { forward!({ let Some(v) = Some(1) else { return; }; v + counted() }); } // 1
fn let_if_keeps() { let no = std::hint::black_box(false); forward!({ let _ = if no { return; } else { 1 }; counted() }); } // 1
fn runs_panicking(f: fn()) -> usize {
    let before = COUNTED.load(Ordering::SeqCst);
    assert!(std::panic::catch_unwind(f).is_err());
    COUNTED.load(Ordering::SeqCst) - before
}

// A break or continue in a transcriber orders the fragments around it, as it does in an argument.
macro_rules! or_break { ($e:expr) => { match $e { Some(v) => v, None => break } } }
macro_rules! skip_rest { ($a:expr, $b:expr) => {{ $a; continue; $b }} }
macro_rules! until { ($e:expr) => { loop { $e; break; } } }
fn peek() -> Option<i32> { counted(); None }
fn transcriber_or_break() { loop { or_break!(peek()); } } // 1: the break comes after the argument ran
fn transcriber_continue() { for _ in 0..2 { skip_rest!(counted(), decoy()); } } // 2: decoy never runs
fn transcriber_loop_break() { until!(counted()); } // 1

// A local item is a scope of its own: rustc runs the calls of the block around it, and the body of
// the item only when the item is used. `inner_call` adds 100 where `counted` adds 1. The calls
// the index leaves out are real ones: the body of a used `local`, a called closure, an awaited block.
fn inner_call() -> i32 { COUNTED.fetch_add(100, Ordering::SeqCst); 5 }
const fn konst() -> i32 { 3 }
fn item_fn_unused() { forward!({ fn local() { inner_call(); } counted(); }) } // 1
fn item_fn_called() { forward!({ fn local() { inner_call(); } local(); counted(); }) } // 101, `local` is a name of the block: not linked
fn item_impl() { forward!({ struct S; impl S { fn run(&self) { inner_call(); } } counted(); }) } // 1
fn item_const() { forward!({ const K: i32 = konst(); counted(); }) } // 1, evaluated by the compiler
fn item_static() { forward!({ static S: i32 = konst(); counted(); }) } // 1, evaluated by the compiler
fn item_mod() { forward!({ mod m { pub fn run() { super::inner_call(); } } counted(); }) } // 1
fn closure_unused() { forward!({ let _f = || inner_call(); counted(); }) } // 1
fn closure_called() { forward!({ let f = || inner_call(); f(); counted(); }) } // 101, `f` is bound: not linked
fn item_with_use() { forward!({ fn local() { use std::fmt::Write as _; inner_call(); } counted(); }) } // 1: the import belongs to the item
fn closure_with_use() { forward!({ let _f = || { use std::fmt::Write as _; inner_call() }; counted(); }) } // 1: the import belongs to the closure
async fn async_awaited() { forward!({ async { inner_call() }.await; counted(); }) } // 101
fn async_unused() { forward!({ let _f = async { inner_call() }; counted(); }) } // 1

// A path names the macro the written module path reaches, not the last segment.
// Both `pick` macros below are module items; only one evaluates its argument.
mod pick_from {
    pub mod evaluating { macro_rules! pick { ($e:expr) => { $e } } pub(crate) use pick; }
    pub mod discarding { macro_rules! pick { ($e:expr) => { 0 } } pub(crate) use pick; }
}
mod paths {
    macro_rules! fwd { ($e:expr) => { $e } }
    pub(crate) use fwd;
    macro_rules! dropm { ($e:expr) => { 0 } }
    pub(crate) use dropm;
    pub fn via_self() -> i32 { self::fwd!(crate::helper()) }
    pub fn via_self_dropped() -> i32 { self::dropm!(crate::helper()) }
    pub fn via_super_export() -> i32 { super::take!(crate::helper()) }
    pub fn via_super_export_dropped() -> i32 { super::erase_local!(crate::helper()) }
    pub mod inner {
        pub fn via_super_module() -> i32 { super::fwd!(crate::helper()) }
        pub fn via_super_super_export() -> i32 { super::super::take!(crate::helper()) }
    }
}
fn qualified_module() -> i32 { paths::fwd!(helper()) }
fn qualified_module_dropped() -> i32 { paths::dropm!(helper()) }
fn qualified_self_export() -> i32 { self::take!(helper()) }
fn qualified_same_name_evaluating() -> i32 { pick_from::evaluating::pick!(helper()) }
fn qualified_same_name_discarding() -> i32 { pick_from::discarding::pick!(helper()) }

// A module called `std` shadows the standard crate where it is in scope: `std::m!` and
// `self::std::m!` in its parent module name the module's macro, as does `super::std::m!` from a
// child, while a child module that declares no `std` of its own reaches the standard crate with `std::`.
mod local_std {
    mod std {
        macro_rules! fwd { ($e:expr) => { $e } }
        pub(crate) use fwd;
        macro_rules! dropm { ($e:expr) => { 0 } }
        pub(crate) use dropm;
    }
    pub fn via_local_std() -> i32 { std::fwd!(super::helper()) }
    pub fn via_local_std_dropped() -> i32 { std::dropm!(super::helper()) }
    pub fn via_self_std() -> i32 { self::std::fwd!(super::helper()) }
    pub mod child {
        pub fn via_super_std() -> i32 { super::std::fwd!(crate::helper()) }
        pub fn via_child_real_std() { std::println!("{}", crate::helper()); }
    }
}

// An invocation inside a transcriber names the macro visible where the macro is invoked, not where
// it is defined (rustc), so a `panic!` the caller defines or imports replaces the standard one:
// the argument after it still runs (main asserts the results).
macro_rules! halting { ($a:expr, $b:expr) => {{ panic!("x"); $a + $b }} }
fn via_real_panic() -> i32 { halting!(1, helper()) } // panics before helper
mod shadowed_panic {
    macro_rules! panic { ($($t:tt)*) => { 0 } }
    pub fn via_shadowed() -> i32 { halting!(1, crate::helper()) } // 8
}
mod imported_panic {
    use crate::erase_local as panic;
    pub fn via_imported() -> i32 { halting!(1, crate::helper()) } // 8
}
fn via_block_panic() -> i32 { macro_rules! panic { ($($t:tt)*) => { 0 } } halting!(1, helper()) } // 8

// An item macro in a block defines items for the whole block, before the invocation as well as
// after it, and for the blocks nested in it; the block around it and the other functions keep
// the module's `helper`.
macro_rules! make_fn { ($n:ident) => { fn $n() -> i32 { 100 } } }
fn block_item_before() -> i32 { let before = forward!(helper()); make_fn!(helper); before } // 100
fn block_item_after() -> i32 { make_fn!(helper); forward!(helper()) } // 100
fn block_item_nested() -> i32 { make_fn!(helper); { forward!(helper()) } } // 100
fn block_item_braces() -> i32 { make_fn! { helper } forward!(helper()) } // 100: braces need no `;`
// An item written in a scope of its own (a closure, an inner block, an `if`, a loop) of the
// expansion is not in the invoking block: `helper` stays the module's (main asserts 7).
macro_rules! nest_closure { ($n:ident) => { let _f = || { fn $n() -> i32 { 100 } $n() }; } }
macro_rules! nest_block { ($n:ident) => {{ fn $n() -> i32 { 100 } }} }
macro_rules! nest_if { ($n:ident) => { if true { fn $n() -> i32 { 100 } } } }
macro_rules! nest_loop { ($n:ident) => { loop { fn $n() -> i32 { 100 } break; } } }
fn block_nested_closure() -> i32 { nest_closure!(helper); forward!(helper()) } // 7
fn block_nested_block() -> i32 { nest_block!(helper); forward!(helper()) } // 7
fn block_nested_if() -> i32 { nest_if!(helper); forward!(helper()) } // 7
fn block_nested_loop() -> i32 { nest_loop!(helper); forward!(helper()) } // 7
// A statement of a transcriber written with a standard name binds the macro visible where the macro
// is invoked: a `println!` of the caller that writes an item makes `helper` the block's (main asserts).
macro_rules! noisy { () => { println!("{}", 0); } }
fn block_shadowed_println_item() -> i32 {
    macro_rules! println { ($f:expr, $e:expr) => { fn helper() -> i32 { 100 } } }
    noisy!();
    forward!(helper())
} // 100
fn block_standard_println_statement() -> i32 { noisy!(); forward!(helper()) } // 7: the standard println! writes no item
fn block_item_inner() -> i32 { { make_fn!(helper); } forward!(helper()) } // 7
fn block_item_other() -> i32 { forward!(helper()) } // 7
// A call in a macro argument names what the same call written outside the macro names. A statement
// macro the index does not know to write items (a standard one, an unresolved one) leaves the names
// of its block alone, so the plain call beside it and the one in the argument are both linked
// (main asserts the results).
fn block_stmt_println() -> i32 { println!("x"); let _ = helper(); forward!(actual()) } // 42
fn block_stmt_assert() -> i32 { assert!(true); let _ = helper(); forward!(actual()) } // 42
fn block_stmt_debug_assert() -> i32 { debug_assert!(true); let _ = helper(); forward!(actual()) } // 42
fn block_stmt_dbg() -> i32 { dbg!(1); let _ = helper(); forward!(actual()) } // 42
fn block_stmt_vec() -> i32 { vec![1]; let _ = helper(); forward!(actual()) } // 42
fn block_stmt_unresolved() -> i32 { opaque::erase!(1); let _ = helper(); forward!(actual()) } // 42

fn noop_waker() -> Waker {
    fn clone(_: *const ()) -> RawWaker { RawWaker::new(std::ptr::null(), &TABLE) }
    fn noop(_: *const ()) {}
    static TABLE: RawWakerVTable = RawWakerVTable::new(clone, noop, noop, noop);
    unsafe { Waker::from_raw(RawWaker::new(std::ptr::null(), &TABLE)) }
}
fn block_on<F: Future>(future: F) -> F::Output {
    let waker = noop_waker();
    let mut context = Context::from_waker(&waker);
    let mut future = Box::pin(future);
    loop {
        if let Poll::Ready(value) = Pin::as_mut(&mut future).poll(&mut context) { return value; }
    }
}

fn main() {
    assert_eq!(before_local_format(), "7");
    via_println(); via_print(); via_eprintln(); via_eprint(); via_write(); via_writeln(); via_output();
    via_log_value(); via_delayed(); assert_eq!([via_chain(), via_second(), via_cfg()], [7, 7, 0]);
    assert_eq!([via_closure_argument(), via_closure_called()], [0, 7]);
    assert_eq!([via_async_argument(), via_nested_item_argument(), via_closure_in_block_argument()], [0; 3]);
    assert_eq!([via_nested_macro_in_closure(), via_move_closure_argument()], [0; 2]);
    via_deferred_argument(); via_diagnostic(); before_redefinition();
    assert_eq!([via_comma(), via_branch()], [7, 0]); assert!(!via_short_circuit());
    assert_eq!([via_ident(), via_nonident()], [0, 7]);
    standard_alias::via_std_alias(); assert_eq!(std_shadow::via_fake_std(), 0);
    std_shadow::via_absolute_std(); std_shadow::via_absolute_wrapper();
    assert_eq!([via_conditional(true), via_conditional(false)], [7, 99]);
    assert_eq!([via_match(true), via_match(false)], [7, 99]);
    assert_eq!([via_return(), via_early_exit()], [7, 3]);
    assert_eq!([guard_call(), guard_skipped_arm(), guard_false_body(), guard_false_then_wildcard(), guard_after_wildcard(), guard_unknown_then_true(), plain_guard()], [1, 0, 7, 7, 7, 99, 1]);
    assert_eq!([via_known_exit(), via_optional_exit(true), via_optional_exit(false)], [11, 11, 7]);
    assert_eq!([cfg_branches(true), cfg_branches(false)], [7, 19]);
    assert_eq!([block_on(via_await()), block_on(via_discarded_await())], [7, 19]);
    via_break(); via_continue(); after_break(); after_continue();
    assert_eq!([via_break_value(), via_labeled_break(), via_inner_loop_break()], [7, 7, 7]);
    assert_eq!([via_labeled_maybe(true), via_labeled_maybe(false)], [7, 1]);
    assert_eq!(after_labeled_return(), 1); after_labeled_continue();
    assert_eq!(block_on(via_transcriber_await()), 7);
    via_assert_message();
    assert!(std::panic::catch_unwind(via_failed_assert).is_err());
    assert!(std::panic::catch_unwind(via_failed_assert_eq).is_err());
    assert!(std::panic::catch_unwind(via_failed_assert_ne).is_err());
    via_assert(); via_assert_eq(); via_assert_ne(); nested_discard();
    assert!(std::panic::catch_unwind(via_panic).is_err());
    assert_eq!(via_format(), "7"); assert_eq!(via_vec(), [7]); assert!(via_matches());
    assert_eq!([via_dbg(), via_forward(), via_import(), via_path(), sibling()], [7; 5]);
    assert!([via_matches_tuple(), via_matches_turbofish(), via_matches_qualified(), via_matches_guard()].iter().all(|hit| *hit));
    assert_eq!([via_discard(), via_redirect(), via_skip(), via_keep()], [19, 42, 0, 8]);
    assert_eq!([before_binding(), active_binding(), shadow_in_argument()], [8, 9, 3]);
    assert_eq!(via_quote(), "helper()");
    assert_eq!([local_shadow::via_shadow(), named_import::via_named_shadow(), external::via_proc(), external::via_proc_import(), glob::via_glob()], [23, 0, 0, 0, 0]);
    assert_eq!([import_erases::via_outer_import(), import_erases::via_inner_import(), import_erases::via_nested_block(), import_takes::via_inner_erase()], [0, 7, 7, 0]);
    assert_eq!(import_std::via_inner_user(), 0);
    assert_eq!(import_same_scope::via_same_scope_glob(), 7);
    via_external_path(); direct_external_path(); assert_eq!(direct_local_path(), 17);
    assert_eq!(
        [runs(loop_for_body), runs(loop_for_iterable), runs(loop_for_empty), runs(loop_while_body), runs(loop_while_condition), runs(loop_while_let), runs(loop_if_let), runs(loop_until_break), runs(loop_break_value), runs(loop_labeled), runs(loop_in_transcriber)],
        [2, 1, 0, 2, 1, 2, 1, 1, 1, 1, 2]
    );
    assert_eq!([runs(loop_after_break), runs(loop_while_false), runs(loop_closure_body), runs(loop_after_endless)], [0; 4]);
    assert_eq!([runs(loop_inner_break_then_call), runs(loop_labeled_break_leaves_outer), runs(loop_labeled_break_inside_labeled)], [1; 3]);
    assert_eq!(
        [runs(loop_inner_break_stays_inside), runs(loop_inner_labeled_break_stays_inside), runs(loop_inner_while_break_stays_inside), runs(loop_inner_for_break_stays_inside), runs(loop_closure_break_stays_inside), runs(loop_nested_fn_break_stays_inside), runs(loop_async_break_stays_inside)],
        [0; 7]
    );
    assert_eq!(
        [runs(item_fn_unused), runs(item_impl), runs(item_const), runs(item_static), runs(item_mod), runs(closure_unused), runs(async_unused), runs(item_with_use), runs(closure_with_use)],
        [1; 9]
    );
    assert_eq!([runs(item_fn_called), runs(closure_called), runs(|| { block_on(async_awaited()); })], [101; 3]);
    assert_eq!([runs(loop_macro_break), runs(loop_macro_chain_break), runs(loop_macro_arg_break), runs(loop_macro_std_arg_break), runs(loop_macro_labeled_arg_break), runs(loop_macro_lifetime), runs(loop_macro_proc_break)], [1; 7]);
    assert_eq!(
        [runs(loop_macro_absolute_println), runs(loop_macro_println), runs(loop_macro_format), runs(loop_macro_vec), runs(loop_macro_assert), runs(loop_macro_noop), runs(loop_macro_own_loop), runs(loop_macro_labeled_own), runs(loop_macro_return), runs(loop_macro_nested_break)],
        [0; 10]
    );
    assert_eq!([runs_panicking(loop_macro_panic), runs_panicking(loop_macro_unreachable), runs_panicking(after_panic), runs_panicking(after_unreachable)], [0; 4]);
    assert_eq!([runs(after_let_return), runs(after_call_argument_return), runs(after_tuple_return)], [0; 3]);
    assert_eq!(runs_panicking(after_let_panic), 0);
    assert_eq!([runs(let_else_keeps), runs(let_if_keeps)], [1; 2]);
    assert!(std::panic::catch_unwind(via_real_panic).is_err());
    assert_eq!([shadowed_panic::via_shadowed(), imported_panic::via_imported(), via_block_panic()], [8; 3]);
    assert_eq!([block_item_before(), block_item_after(), block_item_nested(), block_item_braces()], [100; 4]);
    assert_eq!([block_shadowed_println_item()], [100]);
    assert_eq!([block_standard_println_statement()], [7]);
    assert_eq!([block_item_inner(), block_item_other(), block_nested_closure(), block_nested_block(), block_nested_if(), block_nested_loop()], [7; 6]);
    assert_eq!([runs(label_shadow_loop), runs(label_shadow_block), runs(label_shadow_loop_block), runs(label_shadow_unlabeled)], [0; 4]);
    assert_eq!([runs(label_outer_from_inner), runs(label_outer_block_from_inner)], [1; 2]);
    assert_eq!([runs(guard_path_segment), runs(guard_field_renamed)], [1; 2]);
    assert_eq!([runs(guard_field_shorthand), runs(guard_binding), runs(guard_at_binding)], [0; 3]);
    assert_eq!([runs(closure_all_in_assert), runs(closure_in_vec)], [1, 0]);
    assert!(via_matches_range()); via_assert_range(); assert_eq!(via_vec_range(), [1]);
    assert_eq!([block_stmt_println(), block_stmt_assert(), block_stmt_debug_assert(), block_stmt_dbg(), block_stmt_vec(), block_stmt_unresolved()], [42; 6]);
    assert_eq!([runs(transcriber_or_break), runs(transcriber_continue), runs(transcriber_loop_break)], [1, 2, 1]);
    assert_eq!([paths::via_self(), paths::via_super_export(), paths::inner::via_super_module(), paths::inner::via_super_super_export()], [7; 4]);
    assert_eq!([paths::via_self_dropped(), paths::via_super_export_dropped()], [0; 2]);
    assert_eq!([qualified_module(), qualified_self_export(), qualified_same_name_evaluating()], [7; 3]);
    assert_eq!([qualified_module_dropped(), qualified_same_name_discarding()], [0; 2]);
    assert_eq!([local_std::via_local_std(), local_std::via_self_std(), local_std::child::via_super_std()], [7; 3]);
    assert_eq!(local_std::via_local_std_dropped(), 0);
    local_std::child::via_child_real_std();
}
