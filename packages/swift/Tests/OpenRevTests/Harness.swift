import Foundation
import XCTest

@testable import OpenRev

/// An app with the SDK, on a device whose clock, network and server the test controls.
final class FakeApp: @unchecked Sendable {
    static let info = info(websiteId: "site1234")
    static func info(websiteId: String) -> AppInfo {
        AppInfo(
            websiteId: websiteId, appId: "com.example.app", version: "2.3.1", os: "ios", osVersion: "17.4", device: "phone", language: "en-CA")
    }

    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("openrev-tests-" + UUID().uuidString)
    let server = FakeServer()
    let time = FakeTime()
    private(set) var client: Client!

    /// Starts the app. With `hold`, it's still waiting for the link that opened it.
    func launch(url: String? = nil, hold: Double = 0, inFront: Bool = true, install: InstallSource? = nil, installedAt: Date? = Date(timeIntervalSince1970: 1_749_999_940), info: AppInfo = FakeApp.info) {
        client = Client(info: info, store: Store(folder: folder), transport: server, clock: time.clock)
        client.start(hold: hold, install: install, installedAt: { install == nil ? nil : installedAt })
        if inFront { client.foreground() }
        if let url { client.handleURL(url) }
        settle()
    }

    func kill() {
        client = nil
        time.dropTimers()
    }

    /// Waits until the client has nothing left to do before a timer fires.
    func settle() {
        var before: Int
        repeat {
            before = server.requests
            client.finishWriting()
            client.finishWriting()
        } while server.requests != before
    }

    func wait(_ ms: Double) {
        settle()
        let end = time.now + ms
        while let timer = time.next(before: end) {
            timer.queue.async(execute: timer.block)
            settle()
        }
        time.now = end
    }

    deinit { try? FileManager.default.removeItem(at: folder) }
}

final class FakeTime: @unchecked Sendable {
    typealias Timer = (at: Double, queue: DispatchQueue, block: @Sendable () -> Void)
    private let lock = NSLock()
    private var current: Double = 1_750_000_000_000
    private var timers: [Timer] = []

    var now: Double {
        get { lock.withLock { current } }
        set { lock.withLock { current = newValue } }
    }

    var clock: Clock {
        Clock(
            now: { self.now },
            after: { ms, queue, block in self.lock.withLock { self.timers.append((self.current + ms, queue, block)) } })
    }

    /// Moves to the first timer due by `end`, and returns it.
    func next(before end: Double) -> Timer? {
        lock.withLock {
            guard let i = timers.indices.min(by: { timers[$0].at < timers[$1].at }), timers[i].at <= end else { return nil }
            current = max(current, timers[i].at)
            return timers.remove(at: i)
        }
    }

    func dropTimers() { lock.withLock { timers = [] } }
}

final class FakeServer: Transport, @unchecked Sendable {
    private let lock = NSLock()
    private var ids: Set<String> = []
    private var recorded: [[String: JSON]] = []
    private var attempts = 0
    private var currentMode = "ok"
    private var poisoned = ""
    private var statusOfPoison = 500
    private var retryAfterSeconds: Double?

    /// See packages/sdk-cases/README.md.
    var mode: String {
        get { lock.withLock { currentMode } }
        set { lock.withLock { currentMode = newValue } }
    }
    var poison: String {
        get { lock.withLock { poisoned } }
        set { lock.withLock { poisoned = newValue } }
    }
    var poisonStatus: Int {
        get { lock.withLock { statusOfPoison } }
        set { lock.withLock { statusOfPoison = newValue } }
    }
    var retryAfter: Double? {
        get { lock.withLock { retryAfterSeconds } }
        set { lock.withLock { retryAfterSeconds = newValue } }
    }
    /// The events it counted, in order.
    var events: [[String: JSON]] { lock.withLock { recorded } }
    var requests: Int { lock.withLock { attempts } }
    var names: [String] { events.map { $0["name"]?.text ?? $0["href"]?.text ?? "" } }

    func send(_ body: Data, aboutForm: Bool, done: @escaping @Sendable (Answer) -> Void) {
        let event = try! JSONDecoder().decode([String: JSON].self, from: body)
        XCTAssertEqual(aboutForm, ["shown", "answer"].contains(event["type"]?.text))
        done(lock.withLock { answer(event) })
    }

    /// What /api/tests says, the drafts by their secret, and how often it was asked.
    private var live: [String: JSON] = ["v": .int(1), "domain": .string("example.com"), "visits": .bool(false), "tests": .array([])]
    private var drafts: [String: JSON] = [:]
    private var timesAsked = 0
    var asked: Int { lock.withLock { timesAsked } }

    func set(tests: [JSON], visits: Bool) { lock.withLock { live["tests"] = .array(tests); live["visits"] = .bool(visits) } }
    func set(draft: JSON, secret: String) { lock.withLock { drafts[secret] = draft } }

    func tests(_ query: String, done: @escaping @Sendable (Data?) -> Void) {
        done(lock.withLock {
            attempts += 1
            timesAsked += 1
            if currentMode == "offline" { return nil }
            if currentMode == "html" { return Data("<html>Sign in</html>".utf8) }
            var answer = live
            if let draft = drafts[query.replacingOccurrences(of: "?preview=", with: "")], case .array(let list) = answer["tests"] { answer["tests"] = .array(list + [draft]) }
            return try! JSONEncoder().encode(answer)
        })
    }

    private var liveForms: JSON = .array([])
    func set(forms: JSON) { lock.withLock { liveForms = forms } }

    func forms(done: @escaping @Sendable (Data?) -> Void) {
        done(lock.withLock {
            attempts += 1
            timesAsked += 1
            if currentMode == "offline" { return nil }
            if currentMode == "html" { return Data("<html>Sign in</html>".utf8) }
            return try! JSONEncoder().encode(["forms": liveForms])
        })
    }

    private func answer(_ event: [String: JSON]) -> Answer {
        attempts += 1
        if currentMode == "offline" { return .offline }
        if currentMode == "html" { return .response(status: 200, body: Data("<html>Sign in</html>".utf8), retryAfter: nil) }
        if !poisoned.isEmpty, (event["name"] ?? event["type"])?.text == poisoned { return .response(status: statusOfPoison, body: Data("<html>Error</html>".utf8), retryAfter: nil) }
        if let status = Int(currentMode) { return .response(status: status, body: Data(#"{"ok":false}"#.utf8), retryAfter: retryAfterSeconds) }
        // OpenRev doesn't know a "shown" again.
        if event["type"]?.text == "shown" || ids.insert(event["id"]!.text!).inserted { recorded.append(event) }
        return currentMode == "lost" ? .lost : .response(status: 202, body: Data(#"{"ok":true}"#.utf8), retryAfter: nil)
    }
}

extension JSON {
    var text: String? { if case .string(let v) = self { return v } else { return nil } }
    var number: Double? {
        switch self {
        case .int(let v): return Double(v)
        case .double(let v): return v
        default: return nil
        }
    }
    var fields: [String: JSON]? { if case .object(let v) = self { return v } else { return nil } }
    var items: [JSON]? { if case .array(let v) = self { return v } else { return nil } }

    /// Whether `self` has everything in `expected`: objects may have more fields.
    func matches(_ expected: JSON) -> Bool {
        if let wanted = expected.fields { return fields.map { mine in wanted.allSatisfy { mine[$0.key]?.matches($0.value) ?? false } } ?? false }
        if let wanted = expected.number { return number == wanted }
        return self == expected
    }
}
