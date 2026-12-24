import Foundation
#if os(iOS) && !targetEnvironment(macCatalyst)
import AdServices
import StoreKit
#endif

/// Collects what Apple says about an install made at that time, and calls back once, within seconds. The names are the
/// ones of the server's `install` event.
typealias InstallSource = @Sendable (_ installedAt: Date, _ done: @escaping @Sendable ([String: JSON]) -> Void) -> Void

/// When the app was installed. Asked on the first launch only. Nil when that isn't an install to report.
typealias InstallDate = @Sendable () -> Date?

enum Install {
    /// An update this much later brought the SDK to an app that was there already.
    static func isUpdate(installed: Date, updated: Date) -> Bool { updated.timeIntervalSince(installed) > 10 * 60 }

    /// Someone who got the app this long before had it before.
    static func isReinstall(installed: Date, firstGot: Date) -> Bool { installed.timeIntervalSince(firstGot) > 24 * 3600 }

    #if os(iOS) && !targetEnvironment(macCatalyst)
    /// Apple can need the network for its answer. The install is reported without it after this long.
    private static let patience: Double = 10

    static func source(appleAds: Bool) -> InstallSource? {
        { installedAt, done in
            let answer = Once(done)
            Task.detached(priority: .utility) {
                // Says which of Apple's own ads led here, if one did. It names no person, and needs no permission. First,
                // so a slow answer to the other question doesn't lose it.
                let token = appleAds ? (try? AAAttribution.attributionToken()) : nil
                let known: [String: JSON] = token.map { ["appleToken": .string($0)] } ?? [:]
                DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + patience) { answer.call(known) }
                guard let date = await firstGotAt(), isReinstall(installed: installedAt, firstGot: date) else { return answer.call(known) }
                answer.call(known.merging(["reinstall": .bool(true)]) { $1 })
            }
        }
    }

    /// iOS makes the app's folder for documents when it installs the app, and a new one for the app itself with every
    /// update. Without both dates, an update that brings the SDK would look like an install, so there's none to report.
    /// iPhone and iPad apps on a Mac don't report any either.
    @Sendable static func date() -> Date? {
        guard !ProcessInfo.processInfo.isiOSAppOnMac,
            let documents = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first,
            let installed = created(documents), let updated = created(Bundle.main.bundleURL.deletingLastPathComponent()),
            !isUpdate(installed: installed, updated: updated)
        else { return nil }
        return installed
    }

    /// Tells iOS that an advertised app was opened, without which it sends no report about the ad. Only on the first
    /// launch, and before the app can set a value of its own. SKAdNetwork passes it on to AdAttributionKit.
    static func registerForPostbacks() {
        if #available(iOS 15.4, *) { SKAdNetwork.updatePostbackConversionValue(0, completionHandler: nil) } else { SKAdNetwork.registerAppForAdNetworkAttribution() }
    }

    private static func created(_ url: URL) -> Date? {
        (try? FileManager.default.attributesOfItem(atPath: url.path))?[.creationDate] as? Date
    }

    /// When this person first got the app, on any device. Nil for a pre-order, whose date is from before the app was out,
    /// and for TestFlight, where Apple always answers 2013.
    private static func firstGotAt() async -> Date? {
        #if targetEnvironment(simulator)
        return nil
        #else
        // Run from Xcode or handed out by hand: Apple doesn't know the app, and could ask the person to sign in.
        guard Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision") == nil else { return nil }
        guard #available(iOS 16.0, *), case .verified(let app) = try? await AppTransaction.shared else { return nil }
        return app.environment == .production && app.preorderDate == nil ? app.originalPurchaseDate : nil
        #endif
    }
    #else
    static func source(appleAds: Bool) -> InstallSource? { nil }
    @Sendable static func date() -> Date? { nil }
    static func registerForPostbacks() {}
    #endif
}

/// Passes on the first call only.
final class Once: @unchecked Sendable {
    private let lock = NSLock()
    private var block: (@Sendable ([String: JSON]) -> Void)?

    init(_ block: @escaping @Sendable ([String: JSON]) -> Void) { self.block = block }

    func call(_ facts: [String: JSON]) {
        lock.lock()
        let first = block
        block = nil
        lock.unlock()
        first?(facts)
    }
}
