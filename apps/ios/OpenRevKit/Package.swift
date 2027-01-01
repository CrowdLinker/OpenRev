// swift-tools-version: 6.0
import PackageDescription

/// Everything in the OpenRev app that isn't a screen: the API client, the models, formatting, saved data and the demo.
/// It has no dependencies and also builds on Linux, so its tests run without a Mac.
let package = Package(
    name: "OpenRevKit",
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [
        .library(name: "OpenRevKit", targets: ["OpenRevKit"]),
        .executable(name: "openrev-demo-data", targets: ["openrev-demo-data"]),
    ],
    targets: [
        // The demo's recordings and heatmaps are files: scripts/update-player.sh takes them from OpenRev.
        .target(name: "OpenRevKit", resources: [.copy("Demo/Watch")]),
        // Writes the demo's visits and payments as rows for a real OpenRev database (scripts/test-server.mjs loads them).
        .executableTarget(name: "openrev-demo-data", dependencies: ["OpenRevKit"]),
        .testTarget(name: "OpenRevKitTests", dependencies: ["OpenRevKit"]),
        // Runs against a real OpenRev when OPENREV_TEST_SERVER is set (scripts/test-server.mjs does that).
        .testTarget(name: "ServerTests", dependencies: ["OpenRevKit"]),
    ]
)
