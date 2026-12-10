#![allow(dead_code)]
// `extern crate stub as std` rebinds the name: `::std` is the workspace crate `stub`, whose
// `println!` drops its arguments, so `helper` is never called (main asserts 0).
extern crate stub as std;
use core::sync::atomic::{AtomicUsize, Ordering};

static RUNS: AtomicUsize = AtomicUsize::new(0);
fn helper() -> i32 { RUNS.fetch_add(1, Ordering::SeqCst); 7 }
fn via_alias_println() -> i32 { ::std::println!("{}", helper()) }

fn main() {
    assert_eq!(via_alias_println(), 0);
    assert_eq!(RUNS.load(Ordering::SeqCst), 0);
}
