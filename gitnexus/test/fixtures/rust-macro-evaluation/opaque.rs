extern crate proc_macro;
use proc_macro::TokenStream;

#[proc_macro]
pub fn erase(_: TokenStream) -> TokenStream { "0".parse().unwrap() }
