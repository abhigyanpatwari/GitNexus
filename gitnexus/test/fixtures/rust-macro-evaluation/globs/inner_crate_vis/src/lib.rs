// A `pub(crate)` glob is visible inside this crate only.
pub(crate) use globs_ext::*;
pub fn visible_item() -> i32 { 5 }
