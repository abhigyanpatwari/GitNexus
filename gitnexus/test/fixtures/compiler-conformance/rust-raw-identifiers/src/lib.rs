mod r#type;

pub mod decoy {
    #[inline(never)]
    pub fn r#match() -> u8 {
        99
    }
}

#[inline(never)]
pub fn caller() -> u8 {
    crate::r#type::r#match()
}
