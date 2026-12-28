#[path = r#"build/mod.rs"#]
mod chosen;
use chosen::*;
use chosen as selected;
use chosen::Handler as SelectedHandler;

pub fn probe() {
    chosen::entry();
}

pub fn via_glob() {
    entry();
}

pub fn via_child() {
    selected::part::read();
}

pub fn via_self() {
    self::selected::part::read();
}

pub fn via_type() {
    crate::SelectedHandler::sample();
}
