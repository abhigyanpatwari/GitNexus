struct Store;
impl Store { fn save(&self) -> i32 { 1 } }

fn typed(store: &Store) -> i32 { store.save() }
// `File` is not indexed: the receiver call below names `save` but has no source target.
fn untyped(file: &std::fs::File) { println!("{:?}", file.save()); }
