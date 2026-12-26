#![allow(dead_code, unused_macros)]
use std::sync::atomic::{AtomicUsize, Ordering};

// `#[macro_use]` makes the macro prelude opaque to the index, so a bare `println!` may not be the
// standard one. A path that names the crate `std` does not depend on that prelude (rustc), and a
// path that names another crate is looked up in that crate, not taken for the standard library.
#[macro_use]
mod hidden { macro_rules! unrelated { () => {} } }

static RUNS: AtomicUsize = AtomicUsize::new(0);
fn helper() -> i32 { RUNS.fetch_add(1, Ordering::SeqCst); 7 }
fn runs(f: fn() -> i32) -> usize { RUNS.store(0, Ordering::SeqCst); f(); RUNS.load(Ordering::SeqCst) }

fn via_absolute_println() -> i32 { ::std::println!("{}", helper()); 0 } // 1
fn via_absolute_format() -> i32 { ::std::format!("{}", helper()).len() as i32 } // 1
fn via_absolute_dbg() -> i32 { ::std::dbg!(helper()) } // 1
fn via_absolute_keep() -> i32 { ::shared::keep!(helper()) } // 1
fn via_relative_keep() -> i32 { shared::keep!(helper()) } // 1
fn via_absolute_deep() -> i32 { ::shared::deep!(helper()) } // 1: a macro_export item is at the crate root
fn via_absolute_drop() -> i32 { ::shared::drop_it!(helper()) } // 0
fn via_relative_drop() -> i32 { shared::drop_it!(helper()) } // 0
// `outside` lies beyond the indexed tree: the index cannot read its macro, so no call is linked.
fn via_unindexed_keep() -> i32 { ::outside::keep_outside!(helper()) } // 1, not linked

// A module of this crate called like the crate `outside` does not make `::outside` mean the module:
// the leading `::` names the crate, whose macro drops its argument, while the module's keeps it.
mod outside { macro_rules! drop_outside { ($e:expr) => { $e } } pub(crate) use drop_outside; }
fn via_same_named_module() -> i32 { ::outside::drop_outside!(helper()) } // 0, not linked: the module's macro would keep it

fn main() {
    assert_eq!([runs(via_absolute_println), runs(via_absolute_format), runs(via_absolute_dbg)], [1; 3]);
    assert_eq!([runs(via_absolute_keep), runs(via_relative_keep), runs(via_absolute_deep)], [1; 3]);
    assert_eq!([runs(via_absolute_drop), runs(via_relative_drop)], [0; 2]);
    assert_eq!(runs(via_unindexed_keep), 1);
    assert_eq!(runs(via_same_named_module), 0);
}
