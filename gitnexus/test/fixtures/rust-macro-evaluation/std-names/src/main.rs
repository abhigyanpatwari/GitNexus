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

fn main() {
    declares_std::declared();
    assert_eq!(imports_std::imported(), 1);
    assert_eq!(
        [star_std::via_std_star_format(), star_prelude::via_prelude_star_format(), star_collections::via_collections_star_format()],
        ["7"; 3]
    );
}
