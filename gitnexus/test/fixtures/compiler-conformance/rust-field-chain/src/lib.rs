pub struct Repo;

impl Repo {
    pub fn save(&self) -> i32 {
        1
    }
}

pub struct Service {
    pub repo: Repo,
}

impl Service {
    pub fn new() -> Self {
        Service { repo: Repo }
    }
}

pub fn execute() -> i32 {
    let svc = Service::new();
    svc.repo.save()
}
