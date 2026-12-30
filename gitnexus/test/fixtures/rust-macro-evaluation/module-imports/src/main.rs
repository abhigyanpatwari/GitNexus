#![allow(dead_code, unused_macros, unused_imports)]
// An import is visible in the module that writes it and the blocks inside it, not in a child module
// (file or inline), not in the parent of a module that writes it, and not outside the function body
// that holds it. Each function says what rustc runs; main asserts it.
use std::sync::atomic::{AtomicUsize, Ordering};

#[macro_export]
macro_rules! erase_all { ($($tokens:tt)*) => { () } }
use crate::erase_all as println;

mod child;

static RUNS: AtomicUsize = AtomicUsize::new(0);
fn helper() -> i32 { RUNS.fetch_add(1, Ordering::SeqCst); 7 }
fn runs(f: fn()) -> usize { RUNS.store(0, Ordering::SeqCst); f(); RUNS.load(Ordering::SeqCst) }

fn via_root() { println!("{}", helper()); } // 0: the root's import replaces println!
fn via_body_import() { use crate::erase_all as format; let _ = format!("{}", helper()); } // 0
fn via_body_other() { let _ = format!("{}", helper()); } // 1: no import of format here
mod inline_child { pub fn via_inline_child() { println!("{}", crate::helper()); } } // 1: the root's import is not inherited
mod inline_import {
    use crate::erase_all as eprintln;
    pub fn via_inline_import() { eprintln!("{}", crate::helper()); } // 0
}
fn via_parent_of_import() { eprintln!("{}", helper()); } // 1: the inline module's import is not the parent's

mod names {
    #[allow(non_camel_case_types)]
    pub struct format {}
}
mod exported { pub use crate::names::format; }
fn via_type_glob() { use names::*; let _ = format!("{}", helper()); }
fn via_reexported_type() { use exported::*; let _ = format!("{}", helper()); }

#[macro_export]
macro_rules! eval_once { ($e:expr) => { $e } }

fn via_raw_module() { r#macros::apply!(helper()); }
fn via_raw_macro() { macros::r#apply!(helper()); }
fn via_raw_both() { r#macros::r#apply!(helper()); }

// A type in a glob cannot hide a macro. Keep these calls outside the root's println import.
mod types {
    #[allow(non_camel_case_types)]
    pub struct println;
    pub enum Shape { Point }
}
mod reexports { pub use crate::types::Shape as format; }
mod caller {
    use crate::types::*;
    use crate::reexports::*;
    pub fn via_nested_type_glob() { println!("{}", crate::helper()); }
    pub fn via_reexported_enum() { let _ = format!("{}", crate::helper()); }
    pub fn via_named_type() {
        use crate::types::println;
        println!("{}", crate::helper());
    }
    pub fn via_named_alias() {
        use crate::types::Shape as assert;
        assert!(crate::helper() == 7);
    }
}

mod forward {
    macro_rules! r#type { ($arg:expr) => { $arg } }
    pub(crate) use r#type;
    macro_rules! pass { ($arg:expr) => { $arg } }
    pub(crate) use pass;
}
fn via_raw_first() { r#forward::pass!(helper()); }
fn via_raw_last() { forward::r#type!(helper()); }
fn via_raw_keyword() { r#forward::r#type!(helper()); }

// A macro named std cannot shadow the crate in a qualified path. A module can.
mod macros {
    pub use crate::eval_once as apply;
    macro_rules! hidden { ($($tokens:tt)*) => { () } }
    pub(crate) use hidden as std;
}
mod shadow {
    pub mod std {
        macro_rules! assert { ($($tokens:tt)*) => { () } }
        pub(crate) use assert;
    }
    pub fn via_local_mod_std() { std::assert!(crate::helper() == 7); }
}
fn via_macro_std() {
    macro_rules! std { ($($tokens:tt)*) => { () } }
    std::assert!(helper() == 7);
}
fn via_macro_glob() { use macros::*; std::assert!(helper() == 7); }
fn via_named_macro() { use macros::std; std::assert!(helper() == 7); }

fn via_raw_standard() { r#std::println!("{}", helper()); }
fn via_raw_global() { ::r#std::r#println!("{}", helper()); }
fn via_raw_alias() {
    use ::std as standard;
    r#standard::r#println!("{}", helper());
}

fn main() {
    assert_eq!([runs(via_macro_std), runs(via_macro_glob), runs(via_named_macro)], [1; 3]);
    assert_eq!(runs(shadow::via_local_mod_std), 0);
    assert_eq!([runs(caller::via_named_type), runs(caller::via_named_alias)], [1; 2]);
    assert_eq!([runs(via_raw_standard), runs(via_raw_global), runs(via_raw_alias)], [1; 3]);
    assert_eq!([runs(caller::via_nested_type_glob), runs(caller::via_reexported_enum)], [1; 2]);
    assert_eq!([runs(via_raw_first), runs(via_raw_last), runs(via_raw_keyword)], [1; 3]);
    assert_eq!([runs(via_root), runs(via_body_import)], [0; 2]);
    assert_eq!([runs(via_body_other), runs(inline_child::via_inline_child), runs(child::via_file_child)], [1; 3]);
    assert_eq!(runs(inline_import::via_inline_import), 0);
    assert_eq!(runs(via_parent_of_import), 1);
    assert_eq!([runs(via_type_glob), runs(via_reexported_type)], [1; 2]);
    assert_eq!([runs(via_raw_module), runs(via_raw_macro), runs(via_raw_both)], [1; 3]);
}
