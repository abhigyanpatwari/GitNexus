#![allow(dead_code, unused_imports)]
// `extern crate other as r#core;` at the crate root puts `other` in the extern prelude under the name
// `core`, for the whole crate: `::core` and a bare `core` name it, `::std` and `::alloc` stay the
// standard crates. An `extern crate` inside a module binds the name in that module only. `other`'s
// macros drop their arguments; main asserts how often rustc runs the call.
extern crate other as r#core;
extern crate alloc;
use std::sync::atomic::{AtomicUsize, Ordering};

static RUNS: AtomicUsize = AtomicUsize::new(0);
fn helper() -> bool { RUNS.fetch_add(1, Ordering::SeqCst); true }
fn runs(f: fn()) -> usize { RUNS.store(0, Ordering::SeqCst); f(); RUNS.load(Ordering::SeqCst) }

fn via_std_absolute() { ::std::assert!(helper()); } // 1: `std` is not renamed
fn via_std_relative() { std::assert!(helper()); } // 1
fn via_raw_shadow() { ::r#core::r#assert!(helper()); } // 0: raw core also names other
fn via_core_absolute() { ::core::assert!(helper()); } // 0: `core` is `other`
fn via_core_relative() { core::assert!(helper()); } // 0
mod child {
    pub fn via_child_std() { std::assert!(crate::helper()); } // 1
    pub fn via_child_core() { core::assert!(crate::helper()); } // 0: the extern prelude names `other`
}

// The nested item shadows alloc only in this module. Absolute ::alloc and
// references to alloc elsewhere in the crate still name the standard crate.
mod nested {
    extern crate other as alloc;
    pub fn via_nested_alloc() { alloc::assert!(crate::helper()); } // 0
    pub fn via_nested_absolute() { ::alloc::vec![crate::helper()]; } // 1: `::alloc` is the standard crate
    pub fn via_nested_std() { std::assert!(crate::helper()); } // 1
}
fn via_root_alloc() { ::alloc::vec![helper()]; } // 1

fn main() {
    assert_eq!([runs(via_std_absolute), runs(via_std_relative)], [1; 2]);
    assert_eq!(runs(via_raw_shadow), 0);
    assert_eq!([runs(via_core_absolute), runs(via_core_relative)], [0; 2]);
    assert_eq!([runs(child::via_child_std), runs(child::via_child_core)], [1, 0]);
    assert_eq!(runs(via_root_alloc), 1);
    assert_eq!([runs(nested::via_nested_alloc), runs(nested::via_nested_absolute), runs(nested::via_nested_std)], [0, 1, 1]);
}
