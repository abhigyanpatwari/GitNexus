import SwiftUI
struct Unconstrained { @Environment(Box<Product>.self) var v }
struct ClassOk { @Environment(ClassBound<Derived>.self) var v }
struct ClassSelf { @Environment(ClassBound<Base>.self) var v }
struct ClassBad { @Environment(ClassBound<Product>.self) var v }
struct ProtoOk { @Environment(ProtoBound<Verified>.self) var v }
struct ProtoBad { @Environment(ProtoBound<Product>.self) var v }
struct WhereOk { @Environment(WhereBound<Derived>.self) var v }
struct WhereBad { @Environment(WhereBound<Product>.self) var v }
struct SameOk { @Environment(SameType<Base>.self) var v }
struct TwoOk { @Environment(OneBound<Derived, Product>.self) var v }
struct TwoBad { @Environment(OneBound<Product, Derived>.self) var v }
struct Nested { @Environment(Pair<Box<Product>, Box<Derived>>.self) var v }
struct CondGood { @Environment(ProtoBound<Wrapped<Verified>>.self) var v }
struct CondBad { @Environment(ProtoBound<Wrapped<Product>>.self) var v }
struct ViaExtension { @Environment(ProtoBound<Extended>.self) var v }
