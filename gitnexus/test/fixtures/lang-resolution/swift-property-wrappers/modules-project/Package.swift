// swift-tools-version: 6.0
import PackageDescription
let package = Package(name: "WrapperProbe", targets: [
    .target(name: "Support"), .target(name: "CustomKit"),
    .target(name: "Feature", dependencies: ["Support", "CustomKit"]),
])
