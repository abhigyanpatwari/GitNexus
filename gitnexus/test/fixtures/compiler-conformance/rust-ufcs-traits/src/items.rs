pub trait Shared {
    fn shared(&self) -> u8;
    fn r#match(&self) -> u8;
}

pub struct Item;

impl Shared for Item {
    #[inline(never)]
    fn shared(&self) -> u8 {
        1
    }

    #[inline(never)]
    fn r#match(&self) -> u8 {
        2
    }
}
