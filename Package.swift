// swift-tools-version: 6.0
// The Swift SDK (packages/swift). It's here because Swift Package Manager only reads a manifest at the root of a
// repository. Guide: docs/tracking/ios-and-mac.md
import PackageDescription

let package = Package(
    name: "OpenRev",
    platforms: [.iOS(.v15), .macOS(.v12)],
    products: [.library(name: "OpenRev", targets: ["OpenRev"])],
    targets: [
        .target(
            name: "OpenRev",
            path: "packages/swift/Sources/OpenRev",
            resources: [.copy("PrivacyInfo.xcprivacy")]
        ),
        .testTarget(
            name: "OpenRevTests",
            dependencies: ["OpenRev"],
            path: "packages/swift/Tests/OpenRevTests"
        ),
    ]
)
