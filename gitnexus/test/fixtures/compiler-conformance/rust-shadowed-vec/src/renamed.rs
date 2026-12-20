use crate::contents::{Address, Store as Vec};

pub fn aliased(xs: &Vec<Address>) -> i32 { xs[0].save() }
