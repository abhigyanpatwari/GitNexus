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

pub struct Slot<T>(T);
impl<T> Slot<T> {
    pub(super) fn value() -> u32 {
        7
    }
}

pub type Concrete = Slot<u32>;
pub type Forward<T> = Slot<T>;

impl Slot<u8> {
    pub(super) fn width() -> u32 {
        8
    }
}

impl Slot<u32> {
    pub(super) fn width() -> u32 {
        32
    }
}

pub type Narrow = Forward<u8>;
