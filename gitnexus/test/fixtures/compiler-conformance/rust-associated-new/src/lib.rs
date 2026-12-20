pub struct Config {
    pub port: u16,
}

impl Config {
    pub fn new() -> Self {
        Config { port: 8080 }
    }

    pub fn port(&self) -> u16 {
        self.port
    }
}

pub fn boot() -> u16 {
    let c = Config::new();
    c.port()
}
