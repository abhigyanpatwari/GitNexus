use std::ops::Index;

pub struct User;
impl User { pub fn save(&self) -> i32 { 1 } }

pub struct Address;
impl Address { pub fn save(&self) -> i32 { 2 } }

pub struct Vec<T>(T, Address);
impl<T> Index<usize> for Vec<T> {
    type Output = Address;
    // Keep the IR comparison focused on the two explicit save calls.
    #[inline(always)]
    fn index(&self, _: usize) -> &Address { &self.1 }
}
