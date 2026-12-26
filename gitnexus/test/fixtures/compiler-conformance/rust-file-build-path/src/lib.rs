#[path = "build.rs"]
mod build;
pub fn probe() {
    build::entry();
}
