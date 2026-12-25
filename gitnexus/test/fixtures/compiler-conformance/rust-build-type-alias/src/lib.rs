#[cfg_attr(target_os = "none", cfg(any()))]
pub mod build;

pub mod parent {
    pub use crate::build::Alias as Selected;
}

// The alias names build::Item even though the caller has its own Item.
pub struct Item;
impl Item {
    pub fn make() -> Self {
        Self
    }

    pub fn read(&self) -> u32 {
        0
    }
}

pub fn through_import() -> u32 {
    // A local value cannot shadow the final segment of a qualified call.
    let make = 0;
    crate::parent::Selected::make() + make
}

pub fn through_module() -> u32 {
    mod make {}
    build::Alias::make()
}

pub fn through_local() -> u32 {
    #[allow(non_camel_case_types)]
    type build = Item;
    let item = build::make();
    item.read()
}
