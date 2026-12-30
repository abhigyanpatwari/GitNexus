#[cfg_attr(target_os = "none", cfg(any()))]
pub mod build;

pub mod parent {
    pub use crate::build::Alias as Selected;
}

// The alias names build::Item even though the caller has its own Item.
pub struct Item;
impl Item {
    pub fn make() -> Self {
        Self
    }

    pub fn read(&self) -> u32 {
        0
    }
}

pub fn through_import() -> u32 {
    // A local value cannot shadow the final segment of a qualified call.
    let make = 0;
    crate::parent::Selected::make() + make
}

pub fn through_module() -> u32 {
    mod make {}
    build::Alias::make()
}

pub fn through_local() -> u32 {
    #[allow(non_camel_case_types)]
    type build = Item;
    let item = build::make();
    item.read()
}

pub fn through_concrete() -> u32 {
    build::Concrete::value()
}

pub fn through_generic() -> u32 {
    build::Forward::<u32>::value()
}

pub fn through_chain() -> u32 {
    build::Narrow::width()
}

pub fn through_specialization() -> u32 {
    build::Forward::<u32>::width()
}

pub fn through_owner() -> u32 {
    build::Slot::<u32>::width()
}

pub fn through_inference() -> u32 {
    build::Forward::unique()
}

pub fn through_placeholder() -> u32 {
    build::Forward::<_>::unique()
}

pub fn through_partial() -> u32 {
    build::Mixed::partial()
}

pub fn through_repeated() -> u32 {
    build::Equal::same()
}

pub fn repeated_parameter<T>(_: T) -> u32 {
    build::Pair::<T, T>::same()
}

// Instantiate the generic caller so the compiler oracle can see its call.
pub fn through_parameter() -> u32 {
    repeated_parameter(0u8)
}

pub fn through_const() -> u32 {
    build::Buffer::<4>::size()
}

pub fn through_const_alias() -> u32 {
    build::Three::size()
}

pub fn through_forwarded_const() -> u32 {
    build::SizedBuffer::<0x03_usize>::size()
}

pub fn square_parameter<const N: usize>(_: [u8; N]) -> u32 {
    build::Grid::<N, N>::square()
}

pub fn through_square_parameter() -> u32 {
    square_parameter([0u8; 3])
}

const WIDTH: usize = 3;
pub fn through_named_const() -> u32 {
    build::Grid::<WIDTH, WIDTH>::square()
}

pub fn through_char() -> u32 {
    build::Code::<'\x61'>::ascii()
}

pub fn through_default() -> u32 {
    build::Choice::<i32>::measure()
}

pub fn through_default_alias() -> u32 {
    build::Alternate::<i32>::measure()
}

pub fn through_nested() -> u32 {
    build::Values::<u8>::width()
}

pub fn through_nested_pair() -> u32 {
    build::Pair::<Vec<u8>, u8>::nested()
}

pub fn through_trait_alias() -> u32 {
    <build::Narrow as build::Inspect>::inspect()
}

#[allow(overflowing_literals)]
pub fn through_overflow() -> u32 {
    build::Byte::<256>::zero()
}

pub fn through_less() -> u32 {
    build::Code::<'<'>::ascii()
}

pub fn through_lifetime() -> u32 {
    build::Slot::<build::View<'_>>::borrowed()
}

pub mod api {
    pub fn produce() -> u32 {
        1
    }
    pub mod sub {
        pub fn produce() -> u32 {
            2
        }
    }
}

pub mod facade {
    pub use crate::api as alias;
}

pub fn through_namespace() -> u32 {
    crate::facade::alias::sub::produce()
}

pub use crate::facade::alias as forwarded;

pub fn through_module_alias() -> u32 {
    crate::forwarded::sub::produce()
}

pub fn through_trait_byte() -> u32 {
    <build::Foo as build::Select<build::Narrow>>::pick()
}

pub fn through_trait_wide() -> u32 {
    <build::Foo as build::Select<build::Wide>>::pick()
}

pub fn through_trait_slot() -> u32 {
    <build::Foo as build::Select<build::Slot<u8>>>::pick()
}

pub fn through_short_array() -> u32 {
    build::Slot::<[u8; 0x3]>::from_array()
}

pub fn through_long_array() -> u32 {
    build::Slot::<[u8; 4]>::from_array()
}

// The lack of whitespace after mut is intentional in both calls.
pub fn through_slice() -> u32 {
    build::Slot::<&mut[u8]>::from_slice()
}

pub fn through_mut_tuple() -> u32 {
    build::Slot::<&mut(u8,)>::from_tuple()
}

pub fn through_unconstrained() -> u32 {
    build::Pair::<std::path::PathBuf, Vec<u8>>::from_external()
}

pub fn through_matrix() -> u32 {
    build::Pair::<[u8; 3], [u16; 0x3]>::from_matrix()
}

pub mod selection {
    pub use crate::build::Wide as Word;
}
pub type Identity<T> = T;
pub type Bytes<T> = [T; 3];

pub fn through_trait_reexport() -> u32 {
    <build::Foo as build::Select<Identity<crate::selection::Word>>>::pick()
}

pub fn through_array_alias() -> u32 {
    build::Slot::<Bytes<u8>>::from_array()
}

pub fn through_fresh_default() -> u32 {
    build::Fresh::<std::path::PathBuf, Vec<u8>>::from_default()
}
