namespace Local { export function work() {return 1;} }
namespace Local { const work=()=>3; export function same() { const value = Local.work; return value() + work(); } }
