pub struct Item;
impl Item {
    pub(super) fn make() -> u32 {
        42
    }
}

mod bridge {
    pub use super::Item as Exposed;
}

type Local = self /* declaring module */ :: bridge::Exposed;
pub type Alias = Local;
