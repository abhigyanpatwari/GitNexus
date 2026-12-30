#![allow(dead_code)]
macro_rules! install_print { () => { macro_rules! println { ($msg:literal, $e:expr) => { 55 }; } }; }
install_print!();
macro_rules! take { ($e:expr) => { $e }; }
macro_rules! install_take { () => { macro_rules! take { ($e:expr) => { 19 }; } }; }
install_take!();
fn helper() -> i32 { 7 }
fn generated_shadow() -> i32 { println!("{}", helper()) }
fn generated_workspace() -> i32 { take!(helper()) }
fn main() {}
