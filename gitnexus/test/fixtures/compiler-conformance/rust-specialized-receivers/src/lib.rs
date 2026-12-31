pub struct Slot<T>(pub T);
pub trait Select {
    fn pick(&self) -> u8;
}

impl Select for Slot<u8> {
    #[inline(never)]
    fn pick(&self) -> u8 { 1 }
}

impl Select for Slot<u16> {
    #[inline(never)]
    fn pick(&self) -> u8 { 2 }
}

pub struct Left;
pub struct Right;
impl Select for Slot<Left> {
    #[inline(never)]
    fn pick(&self) -> u8 { 3 }
}

impl Select for Slot<Right> {
    #[inline(never)]
    fn pick(&self) -> u8 { 4 }
}

pub fn eight(x: &Slot<u8>) -> u8 { <Slot<u8> as Select>::pick(x) }
pub fn sixteen(x: &Slot<u16>) -> u8 { <Slot<u16> as Select>::pick(x) }
pub fn left(x: &Slot<Left>) -> u8 { <Slot<Left> as Select>::pick(x) }
pub fn right(x: &Slot<Right>) -> u8 { <Slot<Right> as Select>::pick(x) }
pub fn eight_arg(x: &Slot<u8>) -> u8 { Select::pick(x) }
pub fn sixteen_arg(x: &Slot<u16>) -> u8 { Select::pick(x) }
pub fn left_arg(x: &Slot<crate::Left>) -> u8 { Select::pick(x) }
pub fn right_arg(x: Slot<Right>) -> u8 { Select::pick(&x) }
