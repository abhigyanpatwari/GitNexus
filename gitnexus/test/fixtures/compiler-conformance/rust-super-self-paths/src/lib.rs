mod outer {
    pub fn root_helper() -> i32 {
        5
    }

    pub mod inner {
        pub fn run() -> i32 {
            self::local_helper() + super::root_helper()
        }

        fn local_helper() -> i32 {
            3
        }
    }
}

pub fn boot() -> i32 {
    outer::inner::run()
}
