use std::ops::Index;

pub struct User;
impl User { pub fn save(&self) -> i32 { 1 } }

pub struct Address;
impl Address { pub fn save(&self) -> i32 { 2 } }

pub struct Slot(Address);
impl Index<usize> for Slot {
    type Output = Address;
    #[inline(always)]
    fn index(&self, _: usize) -> &Address { &self.0 }
}

pub struct Vec<T>(T, Address);
pub struct Row(Address);
mod indexing {
    use super::{Address, Row};
    use std::ops::Index;

    impl Index<usize> for Row {
        type Output = Address;
        #[inline(always)]
        fn index(&self, _: usize) -> &Address { &self.0 }
    }
}

pub struct Store<T>(T, User);
impl<T> Index<usize> for Store<T> {
    type Output = User;
    #[inline(always)]
    fn index(&self, _: usize) -> &User { &self.1 }
}

impl<T> Index<usize> for Vec<T> {
    type Output = Address;
    // Keep the IR comparison focused on the two explicit save calls.
    #[inline(always)]
    fn index(&self, _: usize) -> &Address { &self.1 }
}
