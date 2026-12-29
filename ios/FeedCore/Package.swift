// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "FeedCore",
    platforms: [.iOS(.v18), .macOS(.v15)],
    products: [.library(name: "FeedCore", targets: ["FeedCore"])],
    targets: [
        .target(name: "FeedCore"),
        .testTarget(name: "FeedCoreTests", dependencies: ["FeedCore"]),
    ]
)
