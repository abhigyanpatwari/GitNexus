pub trait Alpha {
    fn tag(&self) -> i32;
}

pub trait Beta {
    fn tag(&self) -> i32;
}

pub struct ItemA;
pub struct ItemB;

impl Alpha for ItemA {
    #[inline(never)]
    fn tag(&self) -> i32 {
        1
    }
}

impl Beta for ItemB {
    #[inline(never)]
    fn tag(&self) -> i32 {
        2
    }
}

#[inline(never)]
pub fn pick_alpha(a: &ItemA) -> i32 {
    <ItemA as Alpha>::tag(a)
}

#[inline(never)]
pub fn pick_beta(b: &ItemB) -> i32 {
    Beta::tag(b)
}
