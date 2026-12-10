// Compiler-negative (E0433): a module declared inside the attributed module inherits the attribute.
pub fn from_nested_file() { std::println!("{}", crate::helper()); }
