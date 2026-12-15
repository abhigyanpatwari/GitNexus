impl crate::Identify for crate::items::Item {
    #[inline(never)]
    fn id(&self) -> u8 {
        5
    }
}

impl crate::Identify for crate::other::Item {
    #[inline(never)]
    fn id(&self) -> u8 {
        6
    }
}
