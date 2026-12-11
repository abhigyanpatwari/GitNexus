// Compiler-negative: rustc rejects this file (E0433, cannot find `std`): `#[no_implicit_prelude]`
// is inherited by the modules inside the module that carries it, and no binding of `std` is written.
fn helper() -> i32 { 7 }
#[no_implicit_prelude]
mod attributed {
    pub mod child { pub fn inherited() { std::println!("{}", crate::helper()); } }
}
mod inner_attribute {
    #![no_implicit_prelude]
    pub fn inside() { std::println!("{}", crate::helper()); }
}
// Outside the attributed modules the bare `std` is the extern prelude's.
mod sibling { pub fn outside() { std::println!("{}", crate::helper()); } }
fn main() {}
// A module file: the attribute on its declaration governs it and the modules it declares.
#[no_implicit_prelude]
mod filemod;
