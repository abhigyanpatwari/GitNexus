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
// A module that republishes a glob it cannot resolve may export any macro to its own glob importers.
mod republisher { pub use unseen_crate::prelude::*; }
mod via_republisher {
    use crate::republisher::*;
    pub fn via_republished_glob() -> String { format!("{}", super::helper()) }
}
// A module called `std` shadows the standard crate only inside its own parent module.
mod shadowing {
    pub mod std { macro_rules! fwd { ($e:expr) => { $e } } pub(crate) use fwd; }
    // E0433: the local `std` has no `println`.
    pub fn lacks_println() { std::println!("{}", super::helper()); }
    pub mod child {
        // E0433: the child declares no `std`, so `std` is the standard crate, which has no `fwd`.
        pub fn bare_in_child() -> i32 { std::fwd!(crate::helper()) }
    }
}
fn main() {}

mod raw_first { pub(crate) use crate::names::dbg as r#dbg; }
mod raw_second { pub(crate) use crate::raw_first::*; }
mod raw_consumer {
    use crate::raw_second::*;
    pub fn raw_glob() -> i32 { dbg!(crate::helper()) }
}
