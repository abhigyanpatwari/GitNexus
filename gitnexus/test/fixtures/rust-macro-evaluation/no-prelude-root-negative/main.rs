#![no_implicit_prelude]
// Compiler-negative: rustc rejects this file (E0433): the crate attribute governs every module.
fn helper() -> i32 { 7 }
mod sibling { pub fn whole_crate() { std::println!("{}", crate::helper()); } }
fn main() {}
