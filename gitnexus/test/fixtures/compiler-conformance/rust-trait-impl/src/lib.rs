pub trait Greeter {
    fn greet(&self) -> i32;
}

pub struct English;

impl Greeter for English {
    fn greet(&self) -> i32 {
        1
    }
}

pub fn run(e: &English) -> i32 {
    e.greet()
}
