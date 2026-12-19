class LogA {}
class ListB {}

struct SameArity {
    static func project(_ log: LogA, _ tick: Int) -> Int { 0 }
    static func project(_ items: ListB, _ tick: Int) -> Int { 1 }
}

final class Sink {
    func take(_ log: LogA, _ tick: Int) -> Int { 0 }
    func take(_ items: ListB, _ tick: Int) -> Int { 1 }
}

func built() -> Int { SameArity.project(LogA(), 5) }
func builtList() -> Int { SameArity.project(ListB(), 5) }
func annotated(log: LogA) -> Int { SameArity.project(log, 5) }
func local(sink: Sink) -> Int {
    let items: ListB = ListB()
    return sink.take(items, 1)
}
func inferred(sink: Sink) -> Int {
    let made = LogA()
    return sink.take(made, 1)
}
