pub struct Builder;
pub struct Built;

impl Built {
    pub fn finish(&self) -> i32 {
        9
    }
}

impl Builder {
    pub fn build(&self) -> Built {
        Built
    }
}

pub fn run(b: &Builder) -> i32 {
    b.build().finish()
}
