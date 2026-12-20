pub mod contents;
pub mod renamed;
pub mod keys;
use contents::{Slot, User, Vec};

pub fn shadow(xs: &Vec<User>) -> i32 { xs[0].save() }
pub fn standard(xs: &std::vec::Vec<User>) -> i32 { xs[0].save() }
pub fn concrete(xs: &Slot) -> i32 { xs[0].save() }
pub fn nested(xs: &contents::Row) -> i32 { xs[0].save() }
