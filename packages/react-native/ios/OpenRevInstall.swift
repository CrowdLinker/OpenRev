import Foundation
#if os(iOS) && !targetEnvironment(macCatalyst)
import AdServices
import StoreKit
#endif

/// What Apple says about this install. The Swift SDK's Install.swift does the same.
@objc(OpenRevInstallReader)
final class OpenRevInstallReader: NSObject {
    /// Calls back once, within seconds: with the facts, or with nil when this isn't an install to report.
    @objc(readWithAppleAds:applePostbacks:done:)
    static func read(appleAds: Bool, applePostbacks: Bool, done: @escaping ([String: Any]?) -> Void) {
        #if os(iOS) && !targetEnvironment(macCatalyst)
        guard #available(iOS 14.3, *), let installed = installedAt() else { return done(nil) }
        if applePostbacks { registerForPostbacks() }
        let answer = Once(done)
        DispatchQueue.global(qos: .utility).async {
            // Says which of Apple's own ads led here, if one did. It names no person, and needs no permission. First,
            // so a slow answer to the other question doesn't lose it.
            let token = appleAds ? (try? AAAttribution.attributionToken()) : nil
            let known: [String: Any] = token.map { ["appleToken": $0] } ?? [:]
            DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + patience) { answer.call(known) }
            guard #available(iOS 16.0, *) else { return answer.call(known) }
            Task.detached(priority: .utility) {
                // Someone who got the app a day or more before had it before.
                guard let first = await firstGotAt(), installed.timeIntervalSince(first) > 24 * 3600 else { return answer.call(known) }
                answer.call(known.merging(["reinstall": true]) { $1 })
            }
        }
        #else
        done(nil)
        #endif
    }

    #if os(iOS) && !targetEnvironment(macCatalyst)
    /// Apple can need the network for its answer. The install is reported without it after this long.
    private static let patience: Double = 10
    /// An update this much later brought the SDK to an app that was there already.
    private static let updateGap: Double = 10 * 60

    /// iOS makes the app's folder for documents when it installs the app, and a new one for the app itself with every
    /// update. Without both dates, an update that brings the SDK would look like an install, so there's none to report.
    /// iPhone and iPad apps on a Mac don't report any either.
    @available(iOS 14.3, *)
    private static func installedAt() -> Date? {
        guard !ProcessInfo.processInfo.isiOSAppOnMac,
            let documents = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first,
            let installed = created(documents), let updated = created(Bundle.main.bundleURL.deletingLastPathComponent()),
            updated.timeIntervalSince(installed) <= updateGap
        else { return nil }
        return installed
    }

    private static func created(_ url: URL) -> Date? {
        (try? FileManager.default.attributesOfItem(atPath: url.path))?[.creationDate] as? Date
    }

    /// Tells iOS that an advertised app was opened, without which it sends no report about the ad. SKAdNetwork passes it
    /// on to AdAttributionKit.
    @available(iOS 14.3, *)
    private static func registerForPostbacks() {
        if #available(iOS 15.4, *) { SKAdNetwork.updatePostbackConversionValue(0, completionHandler: nil) } else { SKAdNetwork.registerAppForAdNetworkAttribution() }
    }

    /// When this person first got the app, on any device. Nil for a pre-order, whose date is from before the app was out,
    /// and for TestFlight, where Apple always answers 2013.
    @available(iOS 16.0, *)
    private static func firstGotAt() async -> Date? {
        #if targetEnvironment(simulator)
        return nil
        #else
        // Run from Xcode or handed out by hand: Apple doesn't know the app, and could ask the person to sign in.
        guard Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision") == nil else { return nil }
        guard case .verified(let app) = try? await AppTransaction.shared else { return nil }
        return app.environment == .production && app.preorderDate == nil ? app.originalPurchaseDate : nil
        #endif
    }
    #endif
}

/// Passes on the first call only.
private final class Once: @unchecked Sendable {
    private let lock = NSLock()
    private var block: (([String: Any]?) -> Void)?

    init(_ block: @escaping ([String: Any]?) -> Void) { self.block = block }

    func call(_ facts: [String: Any]) {
        lock.lock()
        let first = block
        block = nil
        lock.unlock()
        first?(facts)
    }
}
