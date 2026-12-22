import Foundation

/// What the SDK tells OpenRev about the device: the system, its version, the kind of device and the language.
enum Device {
    static func info(websiteId: String, appId: String, version: String?) -> AppInfo {
        let system = ProcessInfo.processInfo.operatingSystemVersion
        var info = AppInfo(
            websiteId: websiteId, appId: appId,
            version: version ?? Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String,
            os: "ios", osVersion: "\(system.majorVersion).\(system.minorVersion)", device: "phone",
            language: Locale.preferredLanguages.first)
        #if os(macOS) || targetEnvironment(macCatalyst)
        info.os = "macos"
        info.device = "desktop"
        #elseif os(iOS)
        if ProcessInfo.processInfo.isiOSAppOnMac {
            info.os = "macos"
            info.osVersion = nil
            info.device = "desktop"
        } else if model.hasPrefix("iPad") {
            info.device = "tablet"
        }
        #elseif os(visionOS)
        info.os = "visionOS"
        #elseif os(tvOS)
        info.os = "tvOS"
        #elseif os(watchOS)
        info.os = "watchOS"
        #else
        info.os = "Linux"
        info.device = "desktop"
        #endif
        return info
    }

    /// Cookieless mode tells visitors apart by IP address and user agent, so the user agent names the device too.
    static func userAgent(_ info: AppInfo) -> String {
        "openrev-swift/\(OpenRev.version) (\(info.os) \(info.osVersion ?? "-"); \(model); \(info.language ?? "-"))"
    }

    /// Mac users switch between apps all the time: engaged time is sent in larger pieces than on a phone.
    static var minEngaged: Double {
        #if os(macOS)
        return 10_000
        #else
        return 1000
        #endif
    }

    /// Like "iPhone17,1" or "iPad14,3". Read this way because UIDevice needs the main thread.
    static let model: String = {
        if let simulated = ProcessInfo.processInfo.environment["SIMULATOR_MODEL_IDENTIFIER"] { return simulated }
        #if canImport(Darwin)
        #if os(macOS) || targetEnvironment(macCatalyst)
        let name = "hw.model"
        #else
        let name = "hw.machine"
        #endif
        var size = 0
        guard sysctlbyname(name, nil, &size, nil, 0) == 0, size > 0 else { return "-" }
        var bytes = [UInt8](repeating: 0, count: size)
        guard sysctlbyname(name, &bytes, &size, nil, 0) == 0 else { return "-" }
        return String(decoding: bytes.prefix { $0 != 0 }, as: UTF8.self)
        #else
        return "-"
        #endif
    }()
}
