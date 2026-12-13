mod impls;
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

pub trait Identify {
    fn id(&self) -> u8;
}

pub fn first(item: &items::Item) -> u8 {
    <items::Item as Identify>::id(item)
}

pub fn second(item: &other::Item) -> u8 {
    <other::Item as Identify>::id(item)
}

pub fn pick_path(item: &Item) -> u8 {
    items::Shared::shared(item)
}

pub fn pick_path_other(item: &other::Item) -> u8 {
    crate::items::Shared::shared(item)
}

use crate::items as named;

pub fn pick_path_alias(item: &other::Item) -> u8 {
    named::Shared::r#match(item)
}

pub fn pick_root(item: &items::Item) -> u8 {
    crate::Identify::id(item)
}
