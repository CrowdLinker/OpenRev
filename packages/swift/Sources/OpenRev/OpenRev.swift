import Foundation

/// OpenRev for iPhone, iPad and Mac apps: screens, goals and users on the same dashboard as your website.
///
///     OpenRev.start(host: "https://analytics.example.com", websiteId: "your-website-id")
///     OpenRev.screen("Home")
///     OpenRev.track("subscribed", ["plan": "pro"])
///
/// Every function can be called on any thread, returns at once and never throws. Before `start`, they do nothing.
///
/// Guide: https://github.com/CrowdLinker/OpenRev/blob/main/docs/tracking/ios-and-mac.md
public enum OpenRev {
    /// The SDK's version.
    public static let version = "0.2.0"

    private static let current = Current()

    /// Starts tracking. Call it once, when the app starts; later calls do nothing.
    ///
    /// - Parameters:
    ///   - host: Your OpenRev address, like `https://analytics.example.com`.
    ///   - websiteId: The website's id (Settings → General).
    ///   - appId: The id listed in Settings → Tracking code → Mobile apps. The app's bundle id if you leave it out.
    ///   - appVersion: Shown in the Browsers report. The app's version if you leave it out.
    ///   - appleAds: Asks Apple which of its own ads (Apple Ads) led to an install. Needs no tracking prompt.
    ///   - applePostbacks: Tells iOS that an advertised app was opened, so it reports installs from ads. Leave it out if
    ///     your app or an ad network's SDK sets conversion values.
    ///   - debug: Prints what the SDK does to the console.
    public static func start(
        host: String, websiteId: String, appId: String? = nil, appVersion: String? = nil, appleAds: Bool = false, applePostbacks: Bool = false,
        debug: Bool = false
    ) {
        guard let appId = appId ?? Bundle.main.bundleIdentifier, !appId.isEmpty else {
            return complain("Not started: this app has no bundle id. Pass appId.")
        }
        guard !websiteId.isEmpty else { return complain("Not started: websiteId is empty.") }
        guard let endpoint = endpoint(host) else {
            return complain("Not started: \"\(host)\" isn't an address like https://analytics.example.com.")
        }
        let info = Device.info(websiteId: websiteId, appId: appId.lowercased(), version: appVersion)
        let log: @Sendable (String) -> Void = { message in complain(message) }
        let made = current.set {
            let store = Store(folder: Store.defaultFolder(app: Bundle.main.bundleIdentifier ?? appId))
            if applePostbacks, store.isNew { Install.registerForPostbacks() }
            let client = Client(
                info: info,
                store: store,
                transport: HTTPTransport(endpoint: endpoint, websiteId: websiteId, userAgent: Device.userAgent(info)),
                minEngaged: Device.minEngaged,
                afterMainThread: { block in DispatchQueue.main.async(execute: block) },
                testsChanged: { DispatchQueue.main.async { NotificationCenter.default.post(name: testsChanged, object: nil) } },
                log: debug ? log : nil
            )
            // Before anyone can use it. iOS and macOS hand over the link that opened the app after its first screen
            // appears.
            client.start(hold: 2000, install: Install.source(appleAds: appleAds), installedAt: Install.date)
            return client
        }
        guard let client = made else {
            if debug { complain("start was called again: ignored.") }
            return
        }
        Lifecycle.observe(client)
    }

    /// Records a screen, like a pageview: "Home", "Settings/Billing" or "/pricing". Use names, not ids or titles, so
    /// the Pages report stays readable. In SwiftUI, use `.openRevScreen("Home")`.
    public static func screen(_ name: String) {
        client?.screen(name)
    }

    /// Records a goal, with up to 10 properties.
    public static func track(_ name: String, _ properties: [String: any Sendable] = [:]) {
        client?.track(name, JSON.properties(properties))
    }

    /// Attaches a user to this visitor. OpenRev needs a `userId` or an `email`.
    public static func identify(
        userId: String? = nil, email: String? = nil, name: String? = nil, image: String? = nil, properties: [String: any Sendable] = [:]
    ) {
        client?.identify(userId: userId, email: email, name: name, image: image, props: JSON.properties(properties))
    }

    /// Tells OpenRev that this visitor just paid, with this email or checkout reference, so the payment your provider
    /// reports can be matched. It doesn't record a payment itself.
    public static func payment(email: String? = nil, ref: String? = nil, provider: String? = nil) {
        client?.payment(email: email, ref: ref, provider: provider)
    }

    /// Reads a link that opened the app (a universal link or your own scheme): the website visitor it carries, and its
    /// campaign parameters. Call it from `.onOpenURL` or your scene or app delegate.
    public static func handleURL(_ url: URL) {
        client?.handleURL(url.absoluteString)
    }

    /// Stops (`true`) or resumes (`false`) tracking on this device. Remembered between launches. Stopping also drops
    /// the events that weren't sent yet.
    public static func optOut(_ value: Bool = true) {
        client?.setOptOut(value)
    }

    /// The visitor id, to pass to your backend or checkout. Nil before `start`.
    public static func visitorId() async -> String? {
        guard let client else { return nil }
        return await withCheckedContinuation { done in client.visitorId { done.resume(returning: $0) } }
    }

    /// The id of the current session. Nil before `start`.
    public static func sessionId() async -> String? {
        guard let client else { return nil }
        return await withCheckedContinuation { done in client.sessionId { done.resume(returning: $0) } }
    }

    /// Whether a flag is on, or this visitor gets the new version of an A/B test. Answers at once, from what OpenRev last
    /// said. In SwiftUI, `@OpenRevFlag("new-search")` also draws the view again when a flag changes.
    public static func isOn(_ key: String) -> Bool {
        client?.isOn(key) ?? false
    }

    /// The visitor's version of an A/B test, "original" or "new". It stays the same while the app is open.
    public static func version(of key: String) -> String {
        client?.version(key) ?? "original"
    }

    /// The visitor sees an A/B test now, whichever version. That's how they count, once. Call it where the part that
    /// differs is shown; in SwiftUI, use `.openRevSeen("paywall-headline")` on it.
    public static func seen(_ key: String) {
        client?.seen(key)
    }

    /// Waits until OpenRev has said which tests and flags are on, `seconds` at most. Hardly waits when the app was used
    /// before: the last answer is on the device.
    public static func testsReady(within seconds: Double = 1) async {
        guard let client else { return }
        await withCheckedContinuation { done in client.testsReady(seconds * 1000) { done.resume() } }
    }

    /// Sent on the main thread when a flag or test may have another answer.
    public static let testsChanged = Notification.Name("OpenRevTestsChanged")

    private static var client: Client? {
        if let client = current.client { return client }
        complain("Call OpenRev.start() first.")
        return nil
    }

    private static func complain(_ message: String) {
        print("[OpenRev] \(message)")
    }

    static func endpoint(_ host: String) -> URL? {
        var base = host.trimmingCharacters(in: .whitespacesAndNewlines)
        while base.hasSuffix("/") { base.removeLast() }
        guard let url = URL(string: base + "/api/events"), let scheme = url.scheme?.lowercased(), url.host?.isEmpty == false else { return nil }
        return scheme == "https" || scheme == "http" ? url : nil
    }
}

/// The client `start` made, readable from any thread.
private final class Current: @unchecked Sendable {
    private let lock = NSLock()
    private var value: Client?

    var client: Client? {
        lock.lock()
        defer { lock.unlock() }
        return value
    }

    /// Makes the client, unless there is one: then nil.
    func set(_ make: () -> Client) -> Client? {
        lock.lock()
        defer { lock.unlock() }
        guard value == nil else { return nil }
        value = make()
        return value
    }
}
