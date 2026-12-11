#![allow(dead_code, unused_must_use, deprecated)]
// One row per standard macro. Each function holds `counted()` in an argument of the macro and
// says how often rustc runs it; main asserts the counts, in the debug and in the release profile.
extern crate alloc;
use core::cell::Cell;
use core::sync::atomic::{AtomicUsize, Ordering};
use core::task::Poll;
use std::fmt::Write as _;

static RUNS: AtomicUsize = AtomicUsize::new(0);
fn counted() -> i32 { RUNS.fetch_add(1, Ordering::SeqCst); 7 }
struct Slot { value: i32 }
static SLOT: Slot = Slot { value: 1 };
static mut SLOT_MUT: Slot = Slot { value: 2 };
fn pointer_of(_: i32) -> *const Slot { &SLOT }
fn slot_of(_: i32) -> *mut usize { core::ptr::addr_of_mut!(SLOT_USIZE) }
static mut SLOT_USIZE: usize = 0;
fn pointer_mut_of(_: i32) -> *mut Slot { core::ptr::addr_of_mut!(SLOT_MUT) }
fn runs(f: fn()) -> usize { let before = RUNS.load(Ordering::SeqCst); f(); RUNS.load(Ordering::SeqCst) - before }
fn runs_panicking(f: fn()) -> usize {
    let before = RUNS.load(Ordering::SeqCst);
    assert!(std::panic::catch_unwind(f).is_err());
    RUNS.load(Ordering::SeqCst) - before
}

// Evaluate every argument.
fn m_print() { print!("{}", counted()); } // 1
fn m_println() { println!("{}", counted()); } // 1
fn m_eprint() { eprint!("{}", counted()); } // 1
fn m_eprintln() { eprintln!("{}", counted()); } // 1
fn m_format() { let _ = format!("{}", counted()); } // 1
fn m_format_args() { let _ = format_args!("{}", counted()).to_string(); } // 1
fn m_write() { let mut s = String::new(); write!(s, "{}", counted()); } // 1
fn m_writeln() { let mut s = String::new(); writeln!(s, "{}", counted()); } // 1
fn m_vec() { let _ = vec![counted()]; } // 1
fn m_vec_repeat() { let _ = vec![counted(); 2]; } // 1
fn m_dbg() { dbg!(counted()); } // 1
fn m_try() -> Result<i32, ()> { let v = r#try!(Ok::<i32, ()>(counted())); Ok(v) } // 1
fn m_ready() -> Poll<()> { let _ = core::task::ready!(Poll::Ready(counted())); Poll::Ready(()) } // 1
fn m_pin() { let _ = core::pin::pin!(counted()); } // 1
// Diverge, after their arguments are evaluated.
fn m_panic() { panic!("{}", counted()); } // 1
fn m_unreachable() { unreachable!("{}", counted()); } // 1
fn m_todo() { todo!("{}", counted()); } // 1
fn m_unimplemented() { unimplemented!("{}", counted()); } // 1
// An assertion evaluates its operands; the message only on failure.
fn m_assert() { assert!(counted() > 0); } // 1
fn m_assert_message() { assert!(true, "{}", counted()); } // 0
fn m_assert_eq() { assert_eq!(counted(), 7); } // 1
fn m_assert_ne() { assert_ne!(counted(), 8); } // 1
// debug_assert* expand to `if cfg!(debug_assertions) { assert* }`: 1 in the debug profile, 0 in release.
fn m_debug_assert() { debug_assert!(counted() > 0); } // 1 or 0
fn m_debug_assert_message() { debug_assert!(true, "{}", counted()); } // 0
fn m_debug_assert_eq() { debug_assert_eq!(counted(), 7); } // 1 or 0
fn m_debug_assert_ne() { debug_assert_ne!(counted(), 8); } // 1 or 0
// matches! evaluates its scrutinee; the pattern holds no call.
fn m_matches() -> bool { matches!(counted(), 7) } // 1
// Do not evaluate: the tokens are not an expression, or the macro takes literals only.
fn m_matches_guard() -> bool { matches!(Some(1), Some(v) if counted() > v) } // 1
fn m_matches_guard_skipped() -> bool { matches!(None::<i32>, Some(v) if counted() > v) } // 0
fn m_assert_matches() { std::assert_matches!(counted(), 7); } // 1
fn m_assert_matches_guard() { std::assert_matches!(Some(1), Some(v) if i32::from(counted() == 7) >= v); } // 1
fn m_assert_matches_message() { std::assert_matches!(Some(1), Some(_), "{}", counted()); } // 0
fn m_debug_assert_matches() { std::debug_assert_matches!(counted(), 7); } // 1 or 0
fn m_addr_of() { let _ = unsafe { core::ptr::addr_of!((*pointer_of(counted())).value) }; } // 1
fn m_addr_of_mut() { let _ = unsafe { core::ptr::addr_of_mut!((*pointer_mut_of(counted())).value) }; } // 1
fn m_asm() { unsafe { core::arch::asm!("/* {0} */", in(reg) counted() as usize); } } // 1
fn m_asm_named() { unsafe { core::arch::asm!("/* {x} */", x = in(reg) counted() as usize); } } // 1
fn m_asm_inout() { unsafe { core::arch::asm!("/* {0} */", inout(reg) counted() as usize => _); } } // 1
fn m_asm_out() { unsafe { core::arch::asm!("/* {0} */", inout(reg) 0usize => *slot_of(counted())); } } // 1
fn m_cfg_select() { std::cfg_select! { unix => { counted(); } _ => { counted(); } } } // 1
fn m_stringify() -> &'static str { stringify!(counted()) } // 0
fn m_thread_local() { thread_local! { static LOCAL: Cell<i32> = Cell::new(counted()); } } // 0: lazy
fn m_thread_local_used() { thread_local! { static LOCAL: Cell<i32> = Cell::new(counted()); } LOCAL.with(|c| c.get()); } // 1
fn m_literals() -> (&'static str, Option<&'static str>, &'static str, u32, u32, &'static str, &'static str, bool) {
    (env!("CARGO_PKG_NAME"), option_env!("GITNEXUS_NO_SUCH_VARIABLE"), concat!("a", 1, true), line!(), column!(), file!(), module_path!(), cfg!(all()))
} // no argument can hold a call
// The names a path gives: `core` and `alloc` export some of the macros, `std` all of them.
fn p_core_assert() { core::assert!(counted() > 0); } // 1
fn p_core_assert_eq() { core::assert_eq!(counted(), 7); } // 1
fn p_core_matches() -> bool { ::core::matches!(counted(), 7) } // 1
fn p_core_write() { let mut s = String::new(); core::write!(s, "{}", counted()); } // 1
fn p_core_panic() { core::panic!("{}", counted()); } // 1
fn p_alloc_vec() { let _ = alloc::vec![counted()]; } // 1
fn p_alloc_format() { let _ = alloc::format!("{}", counted()); } // 1
fn p_std_vec() { let _ = std::vec![counted()]; } // 1
fn p_abs_alloc_format() { let _ = ::alloc::format!("{}", counted()); } // 1

const fn const_payload() -> u32 { 42 }
fn m_const_dbg() -> u32 { std::dbg!(const { const_payload() }) }

fn main() {
    assert_eq!(m_const_dbg(), 42);
    let debug = usize::from(cfg!(debug_assertions));
    assert_eq!([runs(m_print), runs(m_println), runs(m_eprint), runs(m_eprintln), runs(m_format), runs(m_format_args), runs(m_write), runs(m_writeln)], [1; 8]);
    assert_eq!([runs(m_vec), runs(m_vec_repeat), runs(m_dbg), runs(|| { m_try(); }), runs(|| { m_ready(); }), runs(m_pin)], [1; 6]);
    assert_eq!([runs_panicking(m_panic), runs_panicking(m_unreachable), runs_panicking(m_todo), runs_panicking(m_unimplemented)], [1; 4]);
    assert_eq!([runs(m_assert), runs(m_assert_message), runs(m_assert_eq), runs(m_assert_ne)], [1, 0, 1, 1]);
    assert_eq!([runs(m_debug_assert), runs(m_debug_assert_message), runs(m_debug_assert_eq), runs(m_debug_assert_ne)], [debug, 0, debug, debug]);
    assert_eq!([runs(|| { m_matches(); }), runs(|| { m_matches_guard(); }), runs(|| { m_matches_guard_skipped(); })], [1, 1, 0]);
    assert_eq!([runs(m_assert_matches), runs(m_assert_matches_guard), runs(m_assert_matches_message)], [1, 1, 0]);
    assert_eq!(runs(m_debug_assert_matches), debug);
    assert_eq!([runs(m_addr_of), runs(m_addr_of_mut), runs(m_asm), runs(m_asm_named), runs(m_asm_inout), runs(m_asm_out), runs(m_cfg_select)], [1; 7]);
    assert_eq!(runs(|| { m_stringify(); }), 0);
    assert_eq!([runs(m_thread_local), runs(m_thread_local_used)], [0, 1]);
    m_literals();
    assert_eq!([runs(p_core_assert), runs(p_core_assert_eq), runs(|| { p_core_matches(); }), runs(p_core_write), runs_panicking(p_core_panic)], [1; 5]);
    assert_eq!([runs(p_alloc_vec), runs(p_alloc_format), runs(p_std_vec), runs(p_abs_alloc_format)], [1; 4]);
}
