#![allow(dead_code, unused_macros)]
// A glob import shadows a standard macro only by exporting a macro of that name (the
// compiler-negative `ambiguous` fixture has those). Each function states what rustc returns.
use std::collections::HashMap;

#[macro_export]
macro_rules! erase_all { ($($tokens:tt)*) => { 0 } }
fn helper() -> i32 { 7 }

mod helpers { pub fn unrelated() -> i32 { 1 } }
mod private_named {
    use crate::erase_all as format;
    pub(crate) mod child {
        use super::*;
        pub fn private_alias_child() -> i32 { self::format!("{}", crate::helper()) }
    }
}
mod caller {
    use crate::private_named::*;
    pub fn private_alias_sibling() -> String { format!("{}", crate::helper()) }
}
mod names { pub(crate) use crate::erase_all as matches; }

mod values_only { pub fn format() {} }
mod value_reexport { pub use crate::values_only::format; }
mod via_value_import {
    use crate::value_reexport::*;
    pub fn via_function_named_format() -> String { format(); format!("{}", crate::helper()) }
}
mod unrelated_glob {
    use crate::helpers::*;
    pub fn via_unrelated_format() -> String { let _ = unrelated(); format!("{}", crate::helper()) } // "7"
    pub fn via_unrelated_std_path() -> String { let _ = unrelated(); std::format!("{}", crate::helper()) } // "7"
}
mod std_glob {
    use std::collections::*;
    pub fn via_std_glob_format() -> String {
        let _: HashMap<i32, i32> = HashMap::new();
        format!("{}", crate::helper()) // "7"
    }
}
mod other_macro_glob {
    use crate::names::*;
    // The glob exports a macro called `matches`; `format!` is not shadowed by it.
    pub fn via_other_macro_glob() -> String { format!("{}", crate::helper()) } // "7"
}

// `globs_ext` lies outside the indexed tree, so a glob of it does not resolve in the index and may
// export any macro. Such a glob keeps the standard macros opaque only next to the globs that can
// reach it: the importer's own, or a glob that a module it imports republishes (`pub use`),
// however many hops away. Rustc finds no macro in `globs_ext`, so every row below prints "7".
mod elsewhere { pub use globs_ext::*; }
mod republisher { pub use globs_ext::*; }
mod via_republisher {
    use crate::republisher::*;
    pub fn via_republished_format() -> String { format!("{}", crate::helper()) } // "7", not linked
}
mod hop_a { pub use crate::hop_b::*; }
mod hop_b { pub use globs_ext::*; }
mod via_two_hops {
    use crate::hop_a::*;
    pub fn via_two_hops_format() -> String { format!("{}", crate::helper()) } // "7", not linked
}
// A glob that is not `pub` is no export: the importer of its module does not see it.
mod hidden { use globs_ext::*; pub fn hidden_item() {} }
mod via_hidden {
    use crate::hidden::*;
    pub fn via_hidden_format() -> String { format!("{}", crate::helper()) } // "7"
}
// A cycle of re-exports is read once; with no unresolved glob in it, it is closed.
mod cycle_a { pub use crate::cycle_b::*; }
mod cycle_b { pub use crate::cycle_a::*; pub fn cycle_item() {} }
mod via_cycle {
    use crate::cycle_a::*;
    pub fn via_cycle_format() -> String { format!("{}", crate::helper()) } // "7"
}
mod open_a { pub use crate::open_b::*; }
mod open_b { pub use crate::open_a::*; pub use globs_ext::*; }
mod via_open_cycle {
    use crate::open_a::*;
    pub fn via_open_cycle_format() -> String { format!("{}", crate::helper()) } // "7", not linked
}

// Other spellings of a glob that resolves in the index: a local enum, a relative path, `super`.
enum Kind { First, Second }
mod enum_glob {
    use crate::Kind::*;
    pub fn via_enum_glob_format() -> String { let _ = First; format!("{}", crate::helper()) } // "7"
}
mod relative_glob {
    use self::inner::*;
    mod inner { pub fn inner_item() {} }
    pub fn via_relative_glob_format() -> String { inner_item(); format!("{}", crate::helper()) } // "7"
    pub mod child {
        use super::*;
        pub fn via_super_glob_format() -> String { format!("{}", crate::helper()) } // "7"
    }
}

// A glob of a crate of the workspace is read as the file the index resolved it to: `inner` is
// closed, `inner_open` republishes a glob of the crate outside the index.
mod crate_glob {
    use inner::*;
    pub fn via_crate_glob_format() -> String { let _ = inner_item(); format!("{}", crate::helper()) } // "7"
}
mod open_crate_glob {
    use inner_open::*;
    pub fn via_open_crate_glob_format() -> String { format!("{}", crate::helper()) } // "7", not linked
}

// A glob is an export only for the importers its visibility reaches. A private glob of a crate or of
// a module, a `pub(crate)` glob of another crate and a `pub(super)` glob seen from outside the parent
// do not reach the importer, so they cannot shadow its macros. The ones that do reach it stay opaque.
mod private_crate_glob {
    use inner_private::*;
    pub fn via_private_crate_glob_format() -> String { let _ = private_item(); format!("{}", crate::helper()) } // "7"
}
mod crate_visible_glob {
    use inner_crate_vis::*;
    pub fn via_crate_visible_glob_format() -> String { let _ = visible_item(); format!("{}", crate::helper()) } // "7"
}
mod super_visible {
    pub mod m { pub(super) use globs_ext::*; pub fn mi() {} }
    pub fn via_super_visible_format() -> String { use self::m::*; format!("{}", crate::helper()) } // "7", not linked: the parent sees it
}
mod outside_super {
    use crate::super_visible::m::*;
    pub fn via_outside_super_format() -> String { mi(); format!("{}", crate::helper()) } // "7"
}
mod crate_scoped { pub(crate) use globs_ext::*; }
mod via_crate_scoped {
    use crate::crate_scoped::*;
    pub fn via_crate_scoped_format() -> String { format!("{}", crate::helper()) } // "7", not linked: the crate sees it
}
mod private_parent {
    use globs_ext::*;
    pub mod child {
        use super::*;
        pub fn via_private_child_format() -> String { format!("{}", crate::helper()) } // "7", not linked: a child sees its parent's private glob
    }
}

// The glob of a crate names the crate's root: what a module of the crate publishes is the module's.
mod hidden_module_glob {
    use inner_hidden::*;
    pub fn via_hidden_module_glob_format() -> String { let _ = hidden_crate_item(); format!("{}", crate::helper()) } // "7"
}
mod open_module_root_glob {
    use inner_open_mod::*;
    pub fn via_open_module_root_format() -> String { let _ = open_crate_item(); format!("{}", crate::helper()) } // "7"
}
mod open_module_glob {
    use inner_open_mod::open::*;
    pub fn via_open_module_glob_format() -> String { format!("{}", crate::helper()) } // "7", not linked: the module's own glob
}

// A restricted glob that an outer `pub use` publishes keeps its own boundary: names a module imports
// by `pub(super) use ext::*;` and re-exports are seen inside that module and not outside it.
mod nest {
    pub mod a { pub(super) use globs_ext::*; pub fn ai() {} }
    pub use self::a::*;
    pub mod user { use super::*; pub fn via_nest_inside_format() -> String { format!("{}", crate::helper()) } } // "7", not linked
}
mod via_nest { use crate::nest::*; pub fn via_nest_outside_format() -> String { ai(); format!("{}", crate::helper()) } } // "7"
mod nest_in {
    pub mod a { pub(in crate::nest_in) use globs_ext::*; pub fn bi() {} }
    pub use self::a::*;
}
mod via_nest_in { use crate::nest_in::*; pub fn via_nest_in_outside_format() -> String { bi(); format!("{}", crate::helper()) } } // "7"
mod nest_crate {
    pub mod a { pub(crate) use globs_ext::*; pub fn ci() {} }
    pub use self::a::*;
}
mod via_nest_crate { use crate::nest_crate::*; pub fn via_nest_crate_format() -> String { ci(); format!("{}", crate::helper()) } } // "7", not linked: the crate sees it

fn main() {
    assert_eq!(via_value_import::via_function_named_format(), "7");
    assert_eq!(
        [
            nest::user::via_nest_inside_format(),
            via_nest::via_nest_outside_format(),
            via_nest_in::via_nest_in_outside_format(),
            via_nest_crate::via_nest_crate_format(),
        ],
        ["7"; 4]
    );
    assert_eq!(
        [
            hidden_module_glob::via_hidden_module_glob_format(),
            open_module_root_glob::via_open_module_root_format(),
            open_module_glob::via_open_module_glob_format(),
        ],
        ["7"; 3]
    );
    assert_eq!(
        [
            private_crate_glob::via_private_crate_glob_format(),
            crate_visible_glob::via_crate_visible_glob_format(),
            super_visible::via_super_visible_format(),
            outside_super::via_outside_super_format(),
            via_crate_scoped::via_crate_scoped_format(),
            private_parent::child::via_private_child_format(),
        ],
        ["7"; 6]
    );
    assert_eq!(unrelated_glob::via_unrelated_format(), "7");
    assert_eq!(caller::private_alias_sibling(), "7");
    assert_eq!(private_named::child::private_alias_child(), 0);
    assert_eq!(unrelated_glob::via_unrelated_std_path(), "7");
    assert_eq!(std_glob::via_std_glob_format(), "7");
    assert_eq!(other_macro_glob::via_other_macro_glob(), "7");
    assert_eq!(
        [
            via_republisher::via_republished_format(),
            via_two_hops::via_two_hops_format(),
            via_hidden::via_hidden_format(),
            via_cycle::via_cycle_format(),
            via_open_cycle::via_open_cycle_format(),
        ],
        ["7"; 5]
    );
    assert_eq!(
        [enum_glob::via_enum_glob_format(), relative_glob::via_relative_glob_format(), relative_glob::child::via_super_glob_format()],
        ["7"; 3]
    );
    assert_eq!([crate_glob::via_crate_glob_format(), open_crate_glob::via_open_crate_glob_format()], ["7"; 2]);
}
