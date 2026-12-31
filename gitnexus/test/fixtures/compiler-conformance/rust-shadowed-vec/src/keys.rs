use super::contents::{Address, User};
use std::ops::Index;

pub struct HashMap<K, V>(K, V);

impl<K, V> Index<usize> for HashMap<K, V> {
    type Output = K;
    #[inline(always)]
    fn index(&self, _: usize) -> &K { &self.0 }
}

impl<K, V> Index<i32> for HashMap<K, V> {
    type Output = V;
    #[inline(always)]
    fn index(&self, _: i32) -> &V { &self.1 }
}

pub fn native(xs: &HashMap<Address, User>) -> i32 { xs[0usize].save() }
pub fn signed(xs: &HashMap<Address, User>) -> i32 { xs[0i32].save() }
pub fn rooted(xs: &crate::keys::HashMap<Address, User>) -> i32 { xs[0usize].save() }
pub fn current(xs: &self::HashMap<Address, User>) -> i32 { xs[0usize].save() }
