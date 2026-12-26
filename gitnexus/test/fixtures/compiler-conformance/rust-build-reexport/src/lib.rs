mod chosen;
mod other;
#[path = "build/mod.rs"]
mod build;
use build as selected;
pub fn probe() -> u32 {
    build::entry()
}
pub fn via_alias() -> u32 {
    selected::entry()
}
pub fn via_self() -> u32 {
    self::selected::entry()
}
pub fn via_other() -> u32 {
    other::entry()
}
