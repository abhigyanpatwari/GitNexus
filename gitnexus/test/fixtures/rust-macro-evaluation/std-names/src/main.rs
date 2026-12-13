#![allow(dead_code, unused_imports)]
// A `std` that another module declares or imports is no name in a module that writes a glob of the
// standard crate: that glob exports standard items only, so `format!` keeps meaning the standard macro.
fn helper() -> i32 { 7 }
mod helpers { pub fn unrelated() -> i32 { 1 } }
mod declares_std { pub mod std { pub fn local() {} } pub fn declared() { std::local(); } }
mod imports_std { use crate::helpers as std; pub fn imported() -> i32 { std::unrelated() } }
mod star_std {
    use std::*;
    pub fn via_std_star_format() -> String { format!("{}", crate::helper()) } // "7"
}
mod star_prelude {
    use std::prelude::v1::*;
    pub fn via_prelude_star_format() -> String { format!("{}", crate::helper()) } // "7"
}
mod star_collections {
    use std::collections::*;
    pub fn via_collections_star_format() -> String { format!("{}", crate::helper()) } // "7"
}

// A function, a constant or a field called like a macro is in another namespace: it shadows nothing,
// so a glob elsewhere in the program does not make `format!` uncertain.
mod functions { pub fn format() -> i32 { 1 } pub fn vec() -> i32 { 2 } pub const dbg: i32 = 3; }
mod star_next_to_functions {
    use crate::helpers::*;
    pub fn via_functions_format() -> String { let _ = unrelated(); format!("{}", crate::helper()) } // "7"
}

// A module that declares a macro called like a standard one does not make a glob of ANOTHER module
// uncertain: the glob exports what the module it names has, here nothing of that name.
mod defines_println { macro_rules! println { ($($tokens:tt)*) => { () } } pub fn x() { println!("{}", 1); } }
mod empty { pub fn nothing() {} }
mod star_empty {
    use crate::empty::*;
    pub fn via_empty_glob_format() -> String { nothing(); format!("{}", crate::helper()) } // "7"
    pub fn via_empty_glob_println() { println!("{}", crate::helper()); } // 1 run
}

fn main() {
    defines_println::x();
    star_empty::via_empty_glob_println();
    assert_eq!(star_empty::via_empty_glob_format(), "7");
    assert_eq!(star_next_to_functions::via_functions_format(), "7");
    assert_eq!(functions::format() + functions::vec() + functions::dbg, 6);
    declares_std::declared();
    assert_eq!(imports_std::imported(), 1);
    assert_eq!(
        [star_std::via_std_star_format(), star_prelude::via_prelude_star_format(), star_collections::via_collections_star_format()],
        ["7"; 3]
    );
}
