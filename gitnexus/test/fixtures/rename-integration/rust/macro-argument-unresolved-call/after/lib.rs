mod operations;
use operations::calculate;

// Neither receiver call has a source target: `File` is not indexed. The call written outside a
// macro is the control; the one inside `println!` must be recorded as unresolved the same way.
fn direct(file: &std::fs::File) { let _ = file.sync_all(); }
fn printed(file: &std::fs::File) { println!("{} {:?}", calculate(1), file.sync_all()); }
