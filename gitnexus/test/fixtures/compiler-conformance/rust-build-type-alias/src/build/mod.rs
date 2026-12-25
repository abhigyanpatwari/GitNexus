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

pub struct Choice<T, U = u8>(T, U);
impl<T> Choice<T, u8> {
    pub(super) fn measure() -> u32 {
        8
    }
}

impl<T> Choice<T, u16> {
    pub(super) fn measure() -> u32 {
        16
    }
}

pub type Alternate<T, U = u16> = Choice<T, U>;

impl<T> Slot<Vec<T>> {
    pub(super) fn width() -> u32 {
        1
    }
}

pub type Values<T> = Slot<Vec<T>>;

impl<T> Pair<Vec<T>, T> {
    pub(super) fn nested() -> u32 {
        2
    }
}

pub trait Inspect {
    fn inspect() -> u32;
}

impl Inspect for Slot<u8> {
    fn inspect() -> u32 {
        8
    }
}

impl Inspect for Slot<u32> {
    fn inspect() -> u32 {
        32
    }
}

pub struct Byte<const N: u8>;
impl Byte<0> {
    pub(super) fn zero() -> u32 {
        0
    }
}

impl Code<'<'> {
    pub(super) fn ascii() -> u32 {
        60
    }
}

pub struct View<'a>(pub &'a u8);
impl<'a> Slot<View<'a>> {
    pub(super) fn borrowed() -> u32 {
        1
    }
}

pub type Wide = Forward<u16>;
pub struct Foo;
pub trait Select<T> {
    fn pick() -> u32;
}

impl Select<Narrow> for Foo {
    fn pick() -> u32 {
        8
    }
}

impl Select<Wide> for Foo {
    fn pick() -> u32 {
        16
    }
}

impl Slot<[u8; 3]> {
    pub(super) fn from_array() -> u32 {
        3
    }
}

impl Slot<[u8; 4]> {
    pub(super) fn from_array() -> u32 {
        4
    }
}

impl Slot<&mut [u8]> {
    pub(super) fn from_slice() -> u32 {
        1
    }
}

impl Slot<&mut (u8,)> {
    pub(super) fn from_tuple() -> u32 {
        1
    }
}

impl<T> Pair<T, Vec<u8>> {
    pub(super) fn from_external() -> u32 {
        8
    }
}

impl<const N: usize> Pair<[u8; N], [u16; N]> {
    pub(super) fn from_matrix() -> u32 {
        16
    }
}

pub struct Fresh<A, B, C = u8>(A, B, C);
impl<T> Fresh<T, Vec<u8>> {
    pub(super) fn from_default() -> u32 {
        8
    }
}
