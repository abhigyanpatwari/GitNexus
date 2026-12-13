pub mod inner;
#[macro_export]
macro_rules! keep { ($e:expr) => { $e } }
#[macro_export]
macro_rules! drop_it { ($e:expr) => { 0 } }
