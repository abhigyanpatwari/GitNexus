mod inner;
pub use inner::compute;

pub fn entry() -> i32 {
    compute()
}
