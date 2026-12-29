struct Cache {
    func load() -> Int { 1 }
    func load(_ x: Int) -> Int { x }
}
func run(_ cache: Cache) -> Int {
    /* 🦉 */ cache.load() + cache.load(2) + cache.load()
}

func labelled(_ x: Int) -> Int { x }
func labelled(x: Int) -> Int { x + 1 }
func labelled(with x: Int) -> Int { x + 2 }
func plain() -> Int { labelled(1) }
func direct() -> Int { labelled(x: 1) }
func external() -> Int { labelled(with: 1) }

struct Box<T> { let value: T }
func number() -> Int { 12 }
func text() -> Int { 17 }
func read(_ box: Box<Int>) -> Int { number() }
func read(_ box: Box<String>) -> Int { text() }
func lone(_ box: Box<Int>) -> Int { number() }
