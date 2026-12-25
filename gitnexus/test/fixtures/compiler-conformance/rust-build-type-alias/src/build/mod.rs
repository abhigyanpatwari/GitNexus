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

pub type Concrete = self /* declaring module */ :: Slot<u32>;
pub type Forward<T> = Slot<T>;

impl Slot<u8> {
    pub(super) fn unique() -> u32 {
        8
    }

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

pub struct Pair<T, U>(T, U);
impl<T> Pair<T, u8> {
    pub(super) fn partial() -> u32 {
        1
    }
}

impl<T> Pair<T, T> {
    pub(super) fn same() -> u32 {
        2
    }
}

pub type Mixed = Pair<u32, u8>;
pub type Equal = Pair<u32, u32>;

pub struct Buffer<const N: usize>;
impl Buffer<3> {
    pub(super) fn size() -> u32 {
        3
    }
}

impl Buffer<4> {
    pub(super) fn size() -> u32 {
        4
    }
}

pub type Three = Buffer<3>;
pub type SizedBuffer<const N: usize> = Buffer<N>;

pub struct Grid<const R: usize, const C: usize>;
impl<const N: usize> Grid<N, N> {
    pub(super) fn square() -> u32 {
        1
    }
}

pub struct Code<const CH: char>;
impl Code<'a'> {
    pub(super) fn ascii() -> u32 {
        97
    }
}
