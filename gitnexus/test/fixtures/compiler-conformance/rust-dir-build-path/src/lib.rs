#[path = "build/mod.rs"]
mod build;
pub fn probe() {
    build::entry();
}
