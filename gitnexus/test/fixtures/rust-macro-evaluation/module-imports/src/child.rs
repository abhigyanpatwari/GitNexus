// A file module does not inherit the import of its parent: `println!` is the standard macro here.
pub fn via_file_child() { println!("{}", crate::helper()); } // 1
