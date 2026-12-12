use crate::items::Shared;

pub struct Item;

impl Shared for Item {
    #[inline(never)]
    fn shared(&self) -> u8 {
        3
    }

    #[inline(never)]
    fn r#match(&self) -> u8 {
        4
    }
}
