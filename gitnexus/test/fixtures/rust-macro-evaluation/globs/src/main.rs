#![allow(dead_code, unused_macros)]
// A glob import shadows a standard macro only by exporting a macro of that name (the
// compiler-negative `ambiguous` fixture has those). Each function states what rustc returns.
use std::collections::HashMap;

#[macro_export]
macro_rules! erase_all { ($($tokens:tt)*) => { 0 } }
fn helper() -> i32 { 7 }

mod helpers { pub fn unrelated() -> i32 { 1 } }
mod names { pub(crate) use crate::erase_all as matches; }

mod unrelated_glob {
    use crate::helpers::*;
    pub fn via_unrelated_format() -> String { let _ = unrelated(); format!("{}", crate::helper()) } // "7"
    pub fn via_unrelated_std_path() -> String { let _ = unrelated(); std::format!("{}", crate::helper()) } // "7"
}
mod std_glob {
    use std::collections::*;
    pub fn via_std_glob_format() -> String {
        let _: HashMap<i32, i32> = HashMap::new();
        format!("{}", crate::helper()) // "7"
    }
}
mod other_macro_glob {
    use crate::names::*;
    // The glob exports a macro called `matches`; `format!` is not shadowed by it.
    pub fn via_other_macro_glob() -> String { format!("{}", crate::helper()) } // "7"
}

fn main() {
    assert_eq!(unrelated_glob::via_unrelated_format(), "7");
    assert_eq!(unrelated_glob::via_unrelated_std_path(), "7");
    assert_eq!(std_glob::via_std_glob_format(), "7");
    assert_eq!(other_macro_glob::via_other_macro_glob(), "7");
}
