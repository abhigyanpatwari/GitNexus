#![allow(dead_code, unused_imports)]
// Under `#[no_implicit_prelude]` a bare `std` is no name: the module has to import the crate or write
// `extern crate std;` itself, and then `std::format!` is the standard macro. `::std::format!` needs no
// binding. Each function says what rustc runs (every row runs `helper` once; main asserts it).
fn helper() -> i32 { 7 }

#[no_implicit_prelude]
mod via_use {
    use ::std;
    pub fn via_use_std() -> ::std::string::String { std::format!("{}", crate::helper()) } // "7"
}
#[no_implicit_prelude]
mod via_extern {
    extern crate std;
    pub fn via_extern_std() -> ::std::string::String { std::format!("{}", crate::helper()) } // "7"
}
#[no_implicit_prelude]
mod via_alias {
    use ::std as s;
    pub fn via_alias_std() -> ::std::string::String { s::format!("{}", crate::helper()) } // "7"
}
#[no_implicit_prelude]
mod via_absolute {
    pub fn via_absolute_std() -> ::std::string::String { ::std::format!("{}", crate::helper()) } // "7"
}
// The import of a parent module is no name of the child: the child imports the crate itself.
#[no_implicit_prelude]
mod via_child_own {
    use ::std;
    pub mod child {
        use ::std;
        pub fn via_child_own_std() -> ::std::string::String { std::format!("{}", crate::helper()) } // "7"
    }
}
// `use super::std;` names the crate through the parent's import, which the index does not follow.
#[no_implicit_prelude]
mod via_super {
    use ::std;
    pub mod child {
        use super::std;
        pub fn via_super_std() -> ::std::string::String { std::format!("{}", crate::helper()) } // "7", not linked
    }
}
// The attribute above makes this file's relative paths wait for a binding of their own: this bare
// `std` is the extern prelude's (rustc runs it), and the index leaves it out.
fn via_free_std() -> String { std::format!("{}", helper()) } // "7", not linked

fn main() {
    assert_eq!(
        [
            via_use::via_use_std(),
            via_extern::via_extern_std(),
            via_alias::via_alias_std(),
            via_absolute::via_absolute_std(),
            via_child_own::child::via_child_own_std(),
            via_super::child::via_super_std(),
            via_free_std(),
        ],
        ["7"; 7]
    );
}
