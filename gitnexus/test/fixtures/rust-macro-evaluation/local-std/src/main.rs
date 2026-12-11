#![allow(dead_code, unused_macros)]
// A module called `std` at the crate root shadows the standard crate in the root module only:
// `std::m!`, `self::std::m!` and `crate::std::m!` name its macros, `super::std::m!` and
// `crate::std::m!` do the same from a child, and a child's own `std::` is still the crate.
mod std {
    macro_rules! fwd { ($e:expr) => { $e } }
    pub(crate) use fwd;
    macro_rules! dropm { ($e:expr) => { 0 } }
    pub(crate) use dropm;
}
fn helper() -> i32 { 7 }
fn via_bare_root() -> i32 { std::fwd!(helper()) } // 7
fn via_bare_root_dropped() -> i32 { std::dropm!(helper()) } // 0
fn via_self_root() -> i32 { self::std::fwd!(helper()) } // 7
fn via_crate_root() -> i32 { crate::std::fwd!(helper()) } // 7
mod child {
    pub fn via_crate_from_child() -> i32 { crate::std::fwd!(crate::helper()) } // 7
    pub fn via_super_from_child() -> i32 { super::std::fwd!(crate::helper()) } // 7
    pub fn via_crate_dropped() -> i32 { crate::std::dropm!(crate::helper()) } // 0
    pub fn via_child_real_std() -> String { std::format!("{}", crate::helper()) } // "7"
}
mod imports {
    mod replacement {
        macro_rules! discard { ($($t:tt)*) => { "replaced" }; }
        pub(crate) use discard as format;
    }
    use self::replacement as std;
    pub fn via_inner_standard_import() -> String {
        use ::std;
        std::format!("{}", crate::helper())
    }
    pub fn via_inner_replacement_import() -> &'static str {
        use ::std;
        {
            use self::replacement as std;
            std::format!("{}", crate::helper())
        }
    }
}
fn main() {
    assert_eq!(imports::via_inner_standard_import(), "7");
    assert_eq!(imports::via_inner_replacement_import(), "replaced");
    assert_eq!([via_bare_root(), via_self_root(), via_crate_root()], [7; 3]);
    assert_eq!([child::via_crate_from_child(), child::via_super_from_child()], [7; 2]);
    assert_eq!([via_bare_root_dropped(), child::via_crate_dropped()], [0; 2]);
    assert_eq!(child::via_child_real_std(), "7");
}
