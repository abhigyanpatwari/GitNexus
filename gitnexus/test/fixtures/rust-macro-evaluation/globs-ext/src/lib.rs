// A crate outside the indexed tree of `globs`: a glob of it cannot resolve in the index,
// and it exports no macro, so rustc leaves the standard macros alone.
pub fn ext_item() -> i32 { 1 }
