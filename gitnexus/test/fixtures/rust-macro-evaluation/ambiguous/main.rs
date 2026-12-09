mod names {
    macro_rules! erase { ($e:expr) => { 0 } }
    pub(crate) use erase as vec;
    macro_rules! forward { ($e:expr) => { $e } }
    pub(crate) use forward as dbg;
}
use names::*;
fn helper() -> i32 { 7 }
fn ambiguous() -> i32 { vec![helper()] }
fn ambiguous_forward() -> i32 { dbg!(helper()) }
use std::println as display;
mod child {
    pub fn missing_import() { display!("{}", super::helper()); }
}
mod first {
    macro_rules! choose { ($e:expr) => { 0 } }
    pub(crate) use choose;
}
mod second {
    macro_rules! choose { ($e:expr) => { $e } }
    pub(crate) use choose;
}
mod collision {
    use crate::first::*;
    use crate::second::*;
    pub fn ambiguous_globs() -> i32 { choose!(super::helper()) }
}
// A glob in the inner scope competes with the outer named import: rustc rejects
// the invocation with E0659, so no argument is evaluated.
#[macro_export]
macro_rules! keep_arg { ($e:expr) => { $e } }
#[macro_export]
macro_rules! erase_arg { ($e:expr) => { 0 } }
mod erasing { pub(crate) use crate::erase_arg as pick; }
use crate::keep_arg as pick;
fn nearer_glob() -> i32 { use erasing::*; pick!(helper()) }
// A glob of a crate the program cannot see may export any macro, so nothing is evaluated.
mod unresolved_glob {
    use unseen_crate::prelude::*;
    pub fn via_unresolved_glob() -> String { format!("{}", super::helper()) }
}
fn main() {}
