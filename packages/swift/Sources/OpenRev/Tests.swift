import Foundation

/// A running A/B test or flag, as OpenRev describes it.
struct LiveTest: Sendable, Equatable {
    var key: String
    var isFlag: Bool
    /// A version's name, and its share of 10,000.
    var versions: [(name: String, share: Int)]
    /// What everyone gets when it isn't on, or when nobody can be told apart.
    var otherwise: String
    /// Milliseconds since 1970. From then on it's over.
    var until: Double?
    /// OpenRev changes a web page for it, or it needs something this version of the SDK doesn't know yet.
    var unknown: Bool

    static let whole = 10_000

    static func == (a: LiveTest, b: LiveTest) -> Bool {
        a.key == b.key && a.isFlag == b.isFlag && a.otherwise == b.otherwise && a.until == b.until && a.unknown == b.unknown
            && a.versions.elementsEqual(b.versions) { $0.name == $1.name && $0.share == $1.share }
    }

    init?(_ json: JSON) {
        guard case .object(let fields) = json, case .string(let key) = fields["key"], case .string(let otherwise) = fields["otherwise"],
            case .array(let list) = fields["versions"]
        else { return nil }
        versions = []
        for version in list {
            guard case .array(let pair) = version, pair.count == 2, case .string(let name) = pair[0], case .int(let share) = pair[1] else { return nil }
            versions.append((name, share))
        }
        self.key = key
        self.otherwise = otherwise
        isFlag = fields["kind"] == .string("flag")
        switch fields["until"] {
        case .int(let time): until = Double(time)
        case .double(let time): until = time
        default: until = nil
        }
        if case .array(let needs) = fields["needs"], !needs.isEmpty { unknown = true } else { unknown = fields["changes"].map { $0 != .null } ?? false }
    }

    /// The version for `unit`, the visitor's id, and whether it counts when they see it.
    func pick(for unit: String?, at now: Double) -> (version: String, counted: Bool) {
        let original = (version: otherwise, counted: false)
        if unknown { return original }
        if let until, now >= until { return original }
        if let all = versions.first(where: { $0.share == Self.whole }) { return (all.name, false) }
        guard let unit else { return original }
        let place = Self.place(key, unit)
        var sum = 0
        for (name, share) in versions {
            sum += share
            if place < sum { return (name, !isFlag) }
        }
        return original
    }

    /// Where somebody stands in a test: 0 to 9,999. The server calculates the same (src/shared/tests.ts), and
    /// packages/sdk-cases/tests.json checks that it stays so.
    static func place(_ key: String, _ unit: String) -> Int {
        Int((UInt64(murmur3("\(key):\(unit)")) * UInt64(whole)) >> 32)
    }

    /// MurmurHash3 (x86, 32 bits, seed 0).
    static func murmur3(_ text: String) -> UInt32 {
        func turn(_ x: UInt32, _ n: UInt32) -> UInt32 { x << n | x >> (32 - n) }
        func mix(_ k: UInt32) -> UInt32 { turn(k &* 0xcc9e_2d51, 15) &* 0x1b87_3593 }
        var h: UInt32 = 0
        var k: UInt32 = 0
        var count: UInt32 = 0
        for byte in text.utf8 {
            k |= UInt32(byte) << (8 * (count & 3))
            if count & 3 == 3 {
                h = turn(h ^ mix(k), 13) &* 5 &+ 0xe654_6b64
                k = 0
            }
            count += 1
        }
        h ^= mix(k) ^ count
        h = (h ^ h >> 16) &* 0x85eb_ca6b
        h = (h ^ h >> 13) &* 0xc2b2_ae35
        return h ^ h >> 16
    }
}

/// Which version somebody gets, from what OpenRev last said. The Kotlin SDK's Tests.kt is the same, and both run
/// packages/sdk-cases/tests.json.
///
/// Used on the client's queue only, except for `known`, which has the answers that were given before.
final class Tests: @unchecked Sendable {
    /// How often an open app asks again, and how soon when there was no answer.
    static let askEvery: Double = 120_000
    static let askAgain: Double = 30_000
    /// An answer this young is good enough for an app that comes back.
    static let fresh: Double = 60_000
    /// After this long in the background, a test may show another version: nobody remembers the last screen.
    static let newVisit: Double = 30 * 60_000

    /// What the client does for this, on its queue.
    struct Host {
        /// The answer of /api/tests, or nil.
        var ask: (_ query: String, _ done: @escaping (JSON?) -> Void) -> Void
        /// The visitor's id, or the visit's on a website without cookies. Nil for somebody who opted out.
        var unit: (_ visits: Bool) -> String?
        /// Tells OpenRev that they saw it.
        var report: (_ key: String, _ version: String, _ unit: String) -> Void
        var save: (JSON) -> Void
        var now: () -> Double
        var after: (_ ms: Double, _ block: @escaping () -> Void) -> Void
        /// A flag or a test may have another answer now.
        var changed: () -> Void
        var log: (String) -> Void
    }
    var host: Host!

    private let lock = NSLock()
    private var answers: [String: String] = [:]

    private struct Shown { let version: String; let counted: Bool; let unit: String? }
    private struct Preview { let key: String; let version: String; var draft: LiveTest?; var asked: Bool }

    private var stored: JSON?
    private var list: [LiveTest]?
    private var visits = false
    /// The app uses tests: only then does it keep asking OpenRev.
    private var used = false
    private var asking = false
    private var askedAt = -Double.infinity
    private var timer = 0
    private var awaySince: Double?
    /// What the app shows, also of a test it doesn't know. It doesn't change while somebody looks.
    private var shown: [String: Shown] = [:]
    /// What was reported, by key and unit: once is enough.
    private var told: Set<String> = []
    private var preview: Preview?
    private var waiting: [Int: () -> Void] = [:]
    private var lastWait = 0

    // MARK: From any thread

    func known(_ key: String) -> String? {
        lock.lock()
        defer { lock.unlock() }
        return answers[key]
    }

    // MARK: On the queue

    /// What the last launch kept.
    func restore(_ answer: JSON?) {
        guard let answer, take(answer) else { return }
        // The app used tests the last time.
        refresh()
    }

    func version(_ key: String) -> String {
        let version = pick(key).version
        lock.lock()
        answers[key] = version
        lock.unlock()
        return version
    }

    /// The answers that were given may not be right any more: another list, another visitor.
    func forget() {
        lock.lock()
        answers = [:]
        lock.unlock()
    }

    /// Calls back with the first answer, or after `wait` milliseconds.
    func ready(_ wait: Double, _ done: @escaping () -> Void) {
        use()
        if isReady { return done() }
        lastWait += 1
        let id = lastWait
        waiting[id] = done
        host.after(max(0, min(wait, 10_000))) { [weak self] in self?.waiting.removeValue(forKey: id)?() }
    }

    /// They see it now. Somebody counts only for the version they'd get now: another id may have come with a link.
    func seen(_ key: String) {
        let shown = pick(key)
        guard shown.counted, let unit = shown.unit, let test = find(key), host.unit(visits) == unit,
            test.pick(for: unit, at: host.now()).counted, told.insert("\(key):\(unit)").inserted
        else { return }
        host.report(key, shown.version, unit)
    }

    /// `openrev_test` of a link: shows that version until the app is closed, without counting.
    func preview(_ text: String?) {
        let parts = (text ?? "").split(separator: ":", omittingEmptySubsequences: false).map(String.init)
        guard (2...3).contains(parts.count), !parts[0].isEmpty, !parts[1].isEmpty else { return }
        preview = Preview(key: parts[0], version: parts[1], draft: nil, asked: parts.count == 2)
        // A draft isn't in the public list.
        if parts.count == 3, parts[2].count >= 16, Client.isId(parts[2]) {
            host.ask("?preview=\(parts[2])") { [weak self] answer in
                guard let self, self.preview?.key == parts[0] else { return }
                self.preview?.draft = Self.read(answer)?.tests.first { $0.key == parts[0] }
                self.preview?.asked = true
                self.news()
            }
        } else {
            preview?.asked = true
        }
        news()
    }

    func background() {
        if awaySince == nil { awaySince = host.now() }
        timer += 1
    }

    func foreground() {
        let newVisit = awaySince.map { host.now() - $0 >= Self.newVisit } ?? false
        awaySince = nil
        if newVisit {
            shown = [:]
            news()
        }
        guard used else { return }
        if host.now() - askedAt >= Self.fresh { refresh() } else { schedule(Self.askEvery) }
    }

    private var isReady: Bool { list != nil && preview?.asked != false }

    private func find(_ key: String) -> LiveTest? { list?.first { $0.key == key } }

    private func pick(_ key: String) -> Shown {
        use()
        let test = find(key)
        if let preview, preview.key == key, (preview.draft ?? test)?.versions.contains(where: { $0.name == preview.version }) == true {
            return Shown(version: preview.version, counted: false, unit: nil)
        }
        // A flag may change while the app is open.
        if let test, test.isFlag { return Shown(version: test.pick(for: host.unit(visits), at: host.now()).version, counted: false, unit: nil) }
        if let before = shown[key] { return before }
        if list == nil { host.log("\"\(key)\" was asked for before the first answer. Wait for testsReady() to show the right version from the start") }
        let unit = host.unit(visits)
        let picked = test?.pick(for: unit, at: host.now()) ?? (version: "original", counted: false)
        let now = Shown(version: picked.version, counted: picked.counted, unit: unit)
        shown[key] = now
        return now
    }

    private func use() {
        if used { return }
        used = true
        refresh()
    }

    private func refresh() {
        if asking { return }
        asking = true
        host.ask("") { [weak self] answer in
            guard let self else { return }
            self.asking = false
            var got = false
            if let answer, Self.read(answer) != nil {
                got = true
                self.askedAt = self.host.now()
                if answer != self.stored, self.take(answer) { self.host.save(answer) }
            }
            self.answerWaiting()
            self.schedule(got ? Self.askEvery : Self.askAgain)
        }
    }

    private func schedule(_ delay: Double) {
        timer += 1
        guard used, awaySince == nil else { return }
        let id = timer
        host.after(delay) { [weak self] in
            guard let self, self.timer == id else { return }
            self.refresh()
        }
    }

    private func take(_ answer: JSON) -> Bool {
        guard let read = Self.read(answer) else { return false }
        stored = answer
        list = read.tests
        visits = read.visits
        news()
        return true
    }

    private func news() {
        forget()
        answerWaiting()
        host.changed()
    }

    private func answerWaiting() {
        guard isReady else { return }
        let blocks = waiting.values
        waiting = [:]
        for block in blocks { block() }
    }

    /// Nil for anything that isn't OpenRev's answer, such as the sign-in page of a Wi-Fi.
    private static func read(_ answer: JSON?) -> (visits: Bool, tests: [LiveTest])? {
        guard case .object(let fields) = answer, case .array(let tests) = fields["tests"] else { return nil }
        return (fields["visits"] == .bool(true), tests.compactMap(LiveTest.init))
    }
}
