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
fn main() {}
