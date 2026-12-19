pub mod contents;
use contents::{User, Vec};

pub fn shadow(xs: &Vec<User>) -> i32 { xs[0].save() }
pub fn standard(xs: &std::vec::Vec<User>) -> i32 { xs[0].save() }
