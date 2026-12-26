pub struct Item;

pub trait Choose {
    fn choose(self) -> u8;
}

impl Choose for Item {
    #[inline(never)]
    fn choose(self) -> u8 { 1 }
}

impl<'a> Choose for &'a Item {
    #[inline(never)]
    fn choose(self) -> u8 { 2 }
}

impl<'a> Choose for &'a mut Item {
    #[inline(never)]
    fn choose(self) -> u8 { 3 }
}

pub trait Inspect {
    fn inspect(&self) -> u8;
}

impl Inspect for Item {
    #[inline(never)]
    fn inspect(&self) -> u8 { 4 }
}

impl Inspect for &crate::Item {
    #[inline(never)]
    fn inspect(self: &Self) -> u8 { 5 }
}

pub fn value(x: Item) -> u8 { Choose::choose(x) }
pub fn borrowed(x: Item) -> u8 { Choose::choose(&x) }
pub fn reference<'a>(x: &'a Item) -> u8 { Choose::choose(x) }
pub fn mutable(x: &mut Item) -> u8 { Choose::choose(x) }
pub fn borrow_mut(mut x: Item) -> u8 { Choose::choose(&mut x) }
pub fn explicit(x: &Item) -> u8 { <&Item as Choose>::choose(x) }
pub fn view(x: Item) -> u8 { Inspect::inspect(&x) }
pub fn from_ref(x: &Item) -> u8 { Inspect::inspect(x) }
pub fn twice(x: &Item) -> u8 { Inspect::inspect(&x) }
pub fn nested(x: &&Item) -> u8 { Inspect::inspect(x) }
pub fn explicit_view(x: &&Item) -> u8 { <&Item as Inspect>::inspect(x) }

pub fn view_mut(x: &mut Item) -> u8 { Inspect::inspect(x) }
pub fn view_borrow_mut(mut x: Item) -> u8 { Inspect::inspect(&mut x) }
pub fn explicit_owned(x: Item) -> u8 { <Item as Choose>::choose(x) }
pub fn explicit_mutable(x: &mut Item) -> u8 { <&mut Item as Choose>::choose(x) }

pub trait Change {
    fn change(&mut self) -> u8;
}
impl Change for Item {
    #[inline(never)]
    fn change(&mut self) -> u8 { 6 }
}
impl<'a> Change for &'a Item {
    #[inline(never)]
    fn change(&mut self) -> u8 { 7 }
}
pub fn change_owned(mut x: Item) -> u8 { Change::change(&mut x) }
pub fn change_ref(mut x: &Item) -> u8 { Change::change(&mut x) }
pub fn change_ref_arg(x: &mut &Item) -> u8 { Change::change(x) }
pub fn change_lifetime<'a>(x: &'a mut &'a Item) -> u8 { Change::change(x) }
// No whitespace is required between the mut keyword and a following borrow.
pub fn change_reference(x: &mut&Item) -> u8 { Change::change(x) }
pub fn change_qualified(x: &mut &crate::Item) -> u8 { <&crate::Item as Change>::change(x) }
pub fn inferred_reborrow(x: &mut &Item) -> u8 { Inspect::inspect(x) }
