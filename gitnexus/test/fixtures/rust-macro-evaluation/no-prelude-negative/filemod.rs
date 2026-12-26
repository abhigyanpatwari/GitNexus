// Compiler-negative (E0433): this file is a `#[no_implicit_prelude]` module and binds no `std`.
pub fn from_file() { std::println!("{}", crate::helper()); }
pub mod nested_file;
