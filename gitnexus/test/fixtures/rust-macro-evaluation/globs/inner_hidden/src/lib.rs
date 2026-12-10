// A `pub use` inside a private module is an item of that module: the crate root exports no glob.
mod hidden { pub use globs_ext::*; }
pub fn hidden_crate_item() -> i32 { 6 }
