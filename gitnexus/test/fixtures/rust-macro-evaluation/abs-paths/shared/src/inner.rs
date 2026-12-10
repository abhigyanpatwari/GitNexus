// A `#[macro_export]` macro is an item of the crate root, whichever module defines it.
#[macro_export]
macro_rules! deep { ($e:expr) => { $e } }
