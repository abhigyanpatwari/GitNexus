// A `pub mod` publishes its glob under its own name, not through the crate root.
pub mod open { pub use globs_ext::*; }
pub fn open_crate_item() -> i32 { 7 }
