pub mod items;
pub mod other;

use items::{Item, Shared};

pub fn pick_imported(item: &Item) -> u8 {
    Shared::shared(item)
}

pub fn pick_qualified(item: &other::Item) -> u8 {
    <crate::other::Item as items::Shared>::shared(item)
}

pub fn pick_raw(item: &Item) -> u8 {
    <Item as Shared>::r#match(item)
}
