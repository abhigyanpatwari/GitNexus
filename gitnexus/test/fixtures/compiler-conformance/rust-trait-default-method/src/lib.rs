pub trait Logger {
    fn log(&self) -> i32 {
        helper()
    }
}

fn helper() -> i32 {
    7
}

pub struct Console;
impl Logger for Console {}

pub fn emit(c: &Console) -> i32 {
    c.log()
}
