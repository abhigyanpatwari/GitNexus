import SwiftUI
struct InBody {
    #if DEBUG
    @Environment(Service.self) var debugOnly
    #endif
    @Environment(Service.self) var always
}
extension InBody {
    #if os(macOS)
    @Environment(Service.self) var macOnly
    #endif
}
struct Outer {
    #if DEBUG
    struct Inner {
        #if os(iOS)
        @Environment(Service.self) var deep
        #endif
    }
    #endif
}
struct Branches {
    #if DEBUG
    var plain = 1
    #else
    @Environment(Service.self) var elseBranch
    #endif
}
