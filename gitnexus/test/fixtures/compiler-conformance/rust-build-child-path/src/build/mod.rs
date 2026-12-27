#[cfg_attr(r#all(), cfg(all()), path = "actual.rs")]
pub mod part;
pub fn entry() {
    part::read();
}

pub struct Handler;
impl Handler {
    pub fn sample() {}
}
