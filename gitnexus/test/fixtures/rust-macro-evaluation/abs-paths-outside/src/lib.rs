#[macro_export]
macro_rules! keep_outside { ($e:expr) => { $e } }
#[macro_export]
macro_rules! drop_outside { ($e:expr) => { 0 } }
