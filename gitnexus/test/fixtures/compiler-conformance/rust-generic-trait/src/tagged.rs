use crate::{Item, Marker, Select};

impl Select<Marker> for Item {
    #[inline(never)]
    fn make() -> u8 { 5 }
    #[inline(never)]
    fn read(&self) -> u8 { 6 }
}
