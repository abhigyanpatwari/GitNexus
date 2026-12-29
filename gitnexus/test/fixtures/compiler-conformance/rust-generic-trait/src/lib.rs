mod tagged;

pub struct Marker;

pub trait Select<T> {
    fn make() -> u8;
    fn read(&self) -> u8;
}

pub struct Item;

impl Select<u8> for Item {
    #[inline(never)]
    fn make() -> u8 { 1 }
    #[inline(never)]
    fn read(&self) -> u8 { 2 }
}

impl Select<u16> for Item {
    #[inline(never)]
    fn make() -> u8 { 3 }
    #[inline(never)]
    fn read(&self) -> u8 { 4 }
}

pub fn small() -> u8 {
    <Item as Select<u8>>::make()
}

pub fn large() -> u8 {
    <Item as Select<u16>>::make()
}

pub fn read_small(item: &Item) -> u8 {
    <Item as Select<u8>>::read(item)
}

pub fn read_large(item: &Item) -> u8 {
    <Item as crate::Select<u16>>::read(item)
}

pub fn read_small_inferred(item: &Item) -> u8 {
    Select::<u8>::read(item)
}

pub fn read_large_inferred(item: &Item) -> u8 {
    crate::Select::<u16>::read(item)
}

pub fn tagged() -> u8 {
    <Item as Select<crate::Marker>>::make()
}

pub fn read_tagged(item: &Item) -> u8 {
    Select::<Marker>::read(item)
}
