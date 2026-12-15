#[macro_export]
macro_rules! take { ($value:expr) => { $value } }
#[macro_export]
macro_rules! erase_local { ($value:expr) => { 0 } }

// An unexported macro in this module cannot shadow a prelude macro in its parent.
macro_rules! format { ($($token:tt)*) => { "unrelated" } }
