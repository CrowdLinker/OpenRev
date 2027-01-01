import Foundation

struct AppInfo: Sendable {
    var websiteId: String
    var appId: String
    var version: String?
    var os: String
    var osVersion: String?
    /// "phone", "tablet" or "desktop".
    var device: String
    var language: String?
}

/// The clock and timers, so tests can move time.
struct Clock: Sendable {
    /// Milliseconds since 1970.
    var now: @Sendable () -> Double
    /// Runs a block on the queue after some milliseconds.
    var after: @Sendable (_ ms: Double, _ queue: DispatchQueue, _ block: @escaping @Sendable () -> Void) -> Void

    static let system = Clock(
        now: { (Date().timeIntervalSince1970 * 1000).rounded() },
        after: { ms, queue, block in queue.asyncAfter(deadline: .now() + ms / 1000, execute: block) }
    )
}

/// The platform-independent part of the SDK. The Kotlin SDK's Client.kt is the same, step by step, and both run
/// packages/sdk-cases/cases.json.
///
/// Every property is used on `queue` only, which is what makes `@unchecked Sendable` true. The public methods can be
/// called on any thread: they note the time and return, and the work happens on the queue, in the order of the calls.
final class Client: @unchecked Sendable {
    /// How long events wait for a link at most, counted from the start.
    static let longestHold: Double = 10_000
    static let sessionTimeout: Double = 30 * 60_000
    /// A link can hand its visitor id to an install this young, as cross-domain links do for new browsers.
    static let adoptWindow: Double = 24 * 3_600_000
    /// Events kept while they can't be sent.
    static let maxQueued = 50
    /// Events kept while they're being sent: only a runaway loop gets here.
    static let maxPending = 1000
    static let maxRetryAfter: Double = 600_000
    static let retryDelays: [Double] = [10_000, 20_000, 40_000, 60_000, 120_000, 300_000]

    let queue = DispatchQueue(label: "io.github.crowdlinker.openrev", qos: .utility)
    /// Set on `queue`, and so nowhere else.
    private let onQueue = DispatchSpecificKey<Bool>()
    private let info: AppInfo
    private let store: Store
    private let transport: any Transport
    private let clock: Clock
    private let minEngaged: Double
    /// Runs a block once the main thread is done with what it has to do now.
    private let afterMainThread: @Sendable (@escaping @Sendable () -> Void) -> Void
    private let log: (@Sendable (String) -> Void)?

    private struct Event {
        let key: String
        var payload: [String: JSON]
        /// The server can't tell one that it gets twice from another one: better lost than doubled.
        var atMostOnce: Bool { payload["type"] == .string("engagement") || payload["type"] == .string("shown") }
    }
    /// An event made while a link may still arrive, with what's needed to make it again.
    private struct Draft {
        let key: String
        let type: String
        let path: String
        let time: Double
    }

    private var state: SavedState?
    /// Opted out or in while the storage was locked.
    private var wantedOptOut: Bool?
    private var events: [Event] = []
    /// The latest visit that OpenRev took a screen or a goal of.
    private var knownVisit: JSON?
    private var lastNumber = 0
    private var path = "/"

    private var holding = false
    private var holdTime: Double = 0
    private var releaseTimer = 0
    private var drafts: [Draft] = []
    /// The campaign one of the drafts carries, for when they're addressed again.
    private var heldCampaign: [[String]] = []
    private var whenReady: [() -> Void] = []

    private var installSource: InstallSource?
    private var installedAt: InstallDate?
    /// The install's event waits for what Apple says.
    private var askingApple = false
    private var askedApple = false
    /// Apple's token is for one use, within a day: not kept with the other facts.
    private var appleToken: JSON?

    private var sending: String?
    /// Events the server failed on while it took others, in this round and over several.
    private var skipped: Set<String> = []
    private var failedRounds: [String: Int] = [:]
    private var countedRound: Set<String> = []
    private var failures = 0
    private var notBefore: Double = 0
    private var timer = 0
    private var whenIdle: [() -> Void] = []

    private let tests = Tests()
    /// The visit that OpenRev knows, from a screen or a goal.
    private var begun: String?
    /// Tests that somebody saw before that.
    private var seenTests: [(key: String, version: String, unit: String, time: Double)] = []
    /// The forms somebody has open, or had, and since when.
    private var openForms: [String: (form: OpenRev.Form, since: Double)] = [:]
    private var answeredForms = AnsweredForms()
    /// Calls back on the queue when a flag or test may have another answer.
    private let testsChanged: @Sendable () -> Void

    private var foregroundAt: Double?
    private var seenForeground = false
    private var engaged: Double = 0

    init(
        info: AppInfo, store: Store, transport: any Transport, clock: Clock = .system, minEngaged: Double = 1000,
        afterMainThread: @escaping @Sendable (@escaping @Sendable () -> Void) -> Void = { $0() },
        testsChanged: @escaping @Sendable () -> Void = {},
        log: (@Sendable (String) -> Void)? = nil
    ) {
        self.afterMainThread = afterMainThread
        self.testsChanged = testsChanged
        self.info = info
        self.store = store
        self.transport = transport
        self.clock = clock
        self.minEngaged = minEngaged
        self.log = log
        queue.setSpecific(key: onQueue, value: true)
        connectTests()
    }

    // MARK: Calls, from any thread

    /// Loads what the last launch left. With `hold`, events aren't sent until the app has been on its first screen, or in
    /// front without one, for that long, so the link that opened it can still say which visitor they belong to. The wait doesn't
    /// start here: a slow launch can take longer than that. With `installedAt`, a new install is reported
    /// too, once `install` has said what Apple knows.
    func start(hold: Double, install: InstallSource? = nil, installedAt: InstallDate? = nil) {
        queue.async { [self] in
            installSource = install
            self.installedAt = installedAt
            holding = hold > 0
            holdTime = hold
            // Launched in the background: events still go out.
            if holding { clock.after(max(hold, Self.longestHold), queue) { [weak self] in self?.release() } }
            _ = load()
            reportInstall()
            pump()
        }
    }

    func screen(_ name: String) {
        let time = clock.now()
        queue.async { [self] in
            let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
            path = Self.encoded(String((trimmed.hasPrefix("/") ? trimmed : "/" + trimmed).prefix(300)))
            // The SDK was started after the app came to the foreground.
            if !seenForeground { enterForeground(time) } else if drafts.allSatisfy({ $0.type != "pageview" }) { releaseSoon() }
            record("pageview", [:], time)
        }
    }

    func track(_ name: String, _ props: JSON?) {
        send("goal", ["name": .text(name), "props": props])
    }

    func identify(userId: String?, email: String?, name: String?, image: String?, props: JSON?) {
        let id = userId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !id.isEmpty || email?.isEmpty == false else {
            log?("identify needs a userId or an email: ignored")
            return
        }
        var all: [String: JSON] = [:]
        if case .object(let values) = props { all = values }
        if let name { all["name"] = .text(name) }
        if let image { all["image"] = .text(image) }
        send("identify", [
            "userId": userId.map(JSON.text), "email": email.map(JSON.text), "name": name.map(JSON.text),
            "image": image.map(JSON.text), "props": .object(all),
        ])
    }

    func payment(email: String?, ref: String?, provider: String?) {
        send("payment", ["email": email.map(JSON.text), "ref": ref.map(JSON.text), "provider": provider.map(JSON.text)])
    }

    func handleURL(_ url: String) {
        queue.async { [self] in
            guard load() else { return }
            let link = Parameters(query: url)
            apply(link, from: "a link")
            tests.preview(link["openrev_test"])
        }
    }

    func setInstallReferrer(_ referrer: String) {
        queue.async { [self] in
            guard load(), state?.referrerRead == false, !referrer.isEmpty else { return }
            state?.referrerRead = true
            apply(installReferrerParameters(referrer), from: "the install referrer")
            save()
        }
    }

    func setOptOut(_ value: Bool) {
        let time = clock.now()
        queue.async { [self] in
            guard load() else {
                wantedOptOut = value
                return
            }
            if state?.optedOut != value {
                // Time from before the choice doesn't count after it.
                engaged = 0
                if foregroundAt != nil { foregroundAt = time }
            }
            state?.optedOut = value
            save()
            tests.forget()
            if value {
                seenTests = []
                openForms = [:]
                answeredForms = AnsweredForms()
                store.removeForms()
                // An install that wasn't sent yet counts if they opt in later.
                if events.contains(where: { $0.payload["type"] == .string("install") }) { state?.install?.due = true }
                save()
                for event in events { store.removeEvent(event.key) }
                events = []
                drafts = []
                heldCampaign = []
            } else {
                reportInstall()
            }
        }
    }

    /// The visitor id, once a link can't change it any more. Nil while the device's storage is locked.
    func visitorId(_ done: @escaping @Sendable (String?) -> Void) {
        ready { [self] in done(load() ? state?.visitor.id : nil) }
    }

    func sessionId(_ done: @escaping @Sendable (String?) -> Void) {
        let time = clock.now()
        ready { [self] in
            guard load() else { return done(nil) }
            done(session(at: time))
            save()
        }
    }

    /// The version of a test, or "on" or "off" for a flag. Answers at once: nothing on the queue waits for the network.
    func version(_ key: String) -> String {
        if let version = tests.known(key) { return version }
        return now {
            guard load() else { return "original" }
            return tests.version(key)
        }
    }

    func isOn(_ key: String) -> Bool { ["new", "on"].contains(version(key)) }

    func seen(_ key: String) {
        queue.async { [self] in if load() { tests.seen(key) } }
    }

    func testsReady(_ wait: Double, _ done: @escaping @Sendable () -> Void) {
        queue.async { [self] in
            if load() { tests.ready(wait, done) } else { done() }
        }
    }

    func foreground() {
        let time = clock.now()
        queue.async { [self] in
            enterForeground(time)
            tests.foreground()
            reportInstall()
            pump()
        }
    }

    func background() {
        let time = clock.now()
        queue.async { [self] in
            if let since = foregroundAt { engaged += max(0, time - since) }
            foregroundAt = nil
            seenForeground = true
            tests.background()
            release()
            guard load(), let session = state?.session, time - session.last <= Self.sessionTimeout else {
                // The server ignores engaged time for a session that is over.
                engaged = 0
                return
            }
            guard engaged > minEngaged else { return }
            record("engagement", ["engagedMs": .int(Int(min(engaged, Self.sessionTimeout)))], time)
            engaged = 0
        }
    }

    /// Calls back once nothing is being sent: everything went out, or it has to wait.
    func idle(_ done: @escaping @Sendable () -> Void) {
        queue.async { [self] in
            if sending == nil && !askingApple { done() } else { whenIdle.append(done) }
        }
    }

    /// Waits until every call so far is on disk. Takes milliseconds: nothing on the queue waits for the network.
    func finishWriting() {
        now {}
    }

    /// Runs the block on the queue and waits for it. Waiting for the queue on the queue itself would crash the app.
    private func now<T>(_ block: () -> T) -> T {
        DispatchQueue.getSpecific(key: onQueue) == true ? block() : queue.sync(execute: block)
    }

    // MARK: State, on the queue

    private func ready(_ block: @escaping @Sendable () -> Void) {
        queue.async { [self] in
            if holding { whenReady.append(block) } else { block() }
        }
    }

    private func load() -> Bool {
        if state != nil { return true }
        do {
            let saved = try store.loadState()
            store.prepare()
            if let saved, Self.isId(saved.visitor.id) {
                state = saved
            } else {
                state = SavedState(visitor: .init(id: Self.newId(), createdAt: clock.now()))
                if let date = installedAt?() { state?.install = .init(id: Self.newId(), installedAt: date) }
                save()
            }
        } catch {
            log?("the storage is locked: not tracking yet")
            return false
        }
        if let wanted = wantedOptOut {
            wantedOptOut = nil
            state?.optedOut = wanted
            save()
        }
        let saved = store.loadEvents()
        lastNumber = saved.last.map { Store.number(of: $0.key) } ?? 0
        if state?.optedOut == true {
            // An install that wasn't sent yet counts if they opt in later.
            if saved.contains(where: { $0.payload["type"] == .string("install") }) { state?.install?.due = true }
            save()
            for event in saved { store.removeEvent(event.key) }
        } else {
            for (key, payload) in saved {
                // An update of the app moved it to another website: what's left belongs to the old one.
                if payload["websiteId"] == .string(info.websiteId) { events.append(Event(key: key, payload: payload)) } else { store.removeEvent(key) }
            }
        }
        tests.restore(store.loadTests())
        answeredForms = store.loadForms()
        return true
    }

    private func save() {
        if let state { store.save(state) }
    }

    private func session(at time: Double) -> String {
        if var session = state?.session, Self.isId(session.id), time - session.last <= Self.sessionTimeout {
            session.last = time
            state?.session = session
            return session.id
        }
        let id = Self.newId()
        state?.session = .init(id: id, last: time)
        tests.forget()
        return id
    }

    private func apply(_ link: Parameters, from source: String) {
        guard let visitor = state?.visitor, state?.optedOut == false else { return }
        var changed = false
        if let id = link["_or_vid"] ?? link["_df_vid"], Self.isId(id), id != visitor.id,
            clock.now() - visitor.createdAt < Self.adoptWindow
        {
            // The visitor from the website: the app continues their journey (funnels and first-touch revenue).
            state?.visitor.id = id
            state?.install?.due = true
            log?("visitor id from \(source): \(id)")
            changed = true
        }
        let campaign = link.campaign
        if !campaign.isEmpty {
            state?.campaign = campaign
            changed = true
        }
        guard changed else { return }
        // A campaign starts a new visit, as landing on a website from one does.
        state?.session = nil
        tests.forget()
        if !drafts.isEmpty, campaign.isEmpty { state?.campaign = heldCampaign }
        // What was recorded while the link was on its way belongs after it.
        for draft in drafts {
            guard let i = events.firstIndex(where: { $0.key == draft.key }) else { continue }
            address(&events[i].payload, draft.type, draft.path, draft.time)
            if Self.beginsVisit(draft.type) { begun = state?.session?.id }
            store.saveEvent(draft.key, events[i].payload)
        }
        save()
        reportInstall()
    }

    /// Tells the server about the install, once, and again when a link says who the visitor is. The server counts an
    /// install's id once, whatever arrives.
    private func reportInstall() {
        guard let install = state?.install, install.due, state?.optedOut == false, !askingApple else { return }
        // Not after the hold: a first visit can be over by then.
        if let installSource, !askedApple {
            askingApple = true
            return installSource(install.installedAt) { [weak self] facts in
                guard let self else { return }
                self.queue.async { [self] in
                    askingApple = false
                    askedApple = true
                    appleToken = facts["appleToken"]
                    state?.install?.facts = facts.filter { $0.key != "appleToken" }
                    save()
                    reportInstall()
                    if sending == nil { endRound() }
                }
            }
        }
        guard !holding else { return }
        var facts = install.facts
        facts["id"] = .string(install.id)
        facts["appleToken"] = appleToken
        guard record("install", ["install": .object(facts)], clock.now()) else { return }
        appleToken = nil
        state?.install?.due = false
        save()
    }

    private func release() {
        guard holding else { return }
        holding = false
        drafts = []
        heldCampaign = []
        let blocks = whenReady
        whenReady = []
        for block in blocks { block() }
        reportInstall()
        tellSeenTests()
        pump()
    }

    /// The app is up, so the link that opened it comes about now.
    private func releaseSoon() {
        guard holding else { return }
        releaseTimer += 1
        let id = releaseTimer
        clock.after(holdTime, queue) { [weak self] in
            // A busy main thread may have the link waiting: it gets its turn first.
            guard let self, self.releaseTimer == id else { return }
            self.afterMainThread { [self] in queue.async { [self] in if releaseTimer == id { release() } } }
        }
    }

    private func enterForeground(_ time: Double) {
        seenForeground = true
        if foregroundAt == nil { foregroundAt = time }
        releaseSoon()
    }

    // MARK: Events, on the queue

    private func send(_ type: String, _ data: [String: JSON?]) {
        let time = clock.now()
        queue.async { [self] in record(type, data.compactMapValues { $0 }, time) }
    }

    /// Whether the event is on its way.
    @discardableResult
    private func record(_ type: String, _ data: [String: JSON], _ time: Double) -> Bool {
        guard load(), state?.optedOut == false else { return false }
        guard events.count < (waiting && type != "answer" ? Self.maxQueued : Self.maxPending) else {
            log?("the queue is full: \(type) dropped")
            return false
        }
        let id = Self.newId()
        var payload = data
        payload["id"] = .string(id)
        payload["type"] = .string(type)
        payload["websiteId"] = .string(info.websiteId)
        if !Self.isAboutForm(type) {
            payload["referrer"] = .null
            payload["language"] = info.language.map(JSON.string)
            var app: [String: JSON] = ["os": .string(info.os), "device": .string(info.device)]
            app["version"] = info.version.map(JSON.string)
            app["osVersion"] = info.osVersion.map(JSON.string)
            payload["app"] = .object(app)
        }
        address(&payload, type, path, time)
        lastNumber += 1
        let key = Store.key(number: lastNumber, id: id)
        if holding { drafts.append(Draft(key: key, type: type, path: path, time: time)) }
        store.saveEvent(key, payload)
        events.append(Event(key: key, payload: payload))
        save()
        if Self.beginsVisit(type) {
            begun = state?.session?.id
            tellSeenTests()
        }
        pump()
        return true
    }

    /// Who did it, in which session and where. The first event of a session carries the campaign.
    private func address(_ payload: inout [String: JSON], _ type: String, _ path: String, _ time: Double) {
        payload["sessionId"] = .string(session(at: time))
        payload["visitorId"] = state.map { .string($0.visitor.id) }
        var query = ""
        if type != "engagement", !Self.isAboutForm(type), let campaign = state?.campaign, !campaign.isEmpty {
            query = Parameters(pairs: campaign).queryString
            // The server ignores an install it knows already, so the next event carries the campaign too.
            if type != "install" { state?.campaign = [] }
            if holding { heldCampaign = campaign }
        }
        payload["href"] = .string("app://\(info.appId)\(path)\(query)")
    }

    // MARK: Sending, on the queue: one event at a time, in order

    /// The server said when to come back. A longer wait than it can ask for means the device's clock was moved.
    private var waiting: Bool {
        let left = notBefore - clock.now()
        return left > 0 && left <= Self.maxRetryAfter
    }

    private func pump() {
        guard sending == nil, !holding, !waiting else { return }
        guard let event = events.first(where: { !skipped.contains($0.key) && !waits($0, for: skipped) }) else { return endRound() }
        var payload = event.payload
        // How long ago, by the device's own clock: the server's may differ, and the event may have waited for a network.
        if case .int(let time) = payload.removeValue(forKey: "seenAt") { payload["ago"] = .int(max(0, Int(clock.now()) - time)) }
        guard let body = try? JSONEncoder().encode(payload) else {
            remove(event.key)
            return pump()
        }
        sending = event.key
        if event.atMostOnce { store.removeEvent(event.key) }
        log?("sending \(text(event.payload["type"])) \(text(event.payload["href"])) \(text(event.payload["name"]))")
        // The client is kept until the answer is in, so the event is always taken off the disk.
        transport.send(body, aboutForm: Self.isAboutForm(text(event.payload["type"]))) { [self] answer in
            queue.async { [self] in received(answer, for: event.key) }
        }
    }

    /// OpenRev refuses a form in a visit it doesn't know yet, so it comes after what begins that visit.
    private func waits(_ event: Event, for failed: Set<String>) -> Bool {
        Self.isAboutForm(text(event.payload["type"])) && event.payload["sessionId"] != knownVisit
            && events.contains { failed.contains($0.key) && $0.payload["sessionId"] == event.payload["sessionId"] && Self.beginsVisit(text($0.payload["type"])) }
    }

    private func received(_ answer: Answer, for key: String) {
        guard sending == key else { return }
        sending = nil
        var delay: Double = 0
        switch answer {
        case .response(let status, let body, _) where Self.failsAlone(status, body) && skipped.count < 3 && events.contains(where: { $0.key != key && !skipped.contains($0.key) && !waits($0, for: skipped.union([key])) }):
            // One event the server fails on must not hold back the others. See `endRound`.
            log?("the server answered \(status) to an event, trying the next one")
            keep(key)
            skipped.insert(key)
            return pump()
        case .response(let status, let body, _) where status < 500 && status != 429 && status != 408 && Self.isObject(body):
            let event = events.first { $0.key == key }?.payload
            remove(key)
            if Self.beginsVisit(text(event?["type"])) { knownVisit = event?["sessionId"] }
            if let reason = Self.refusal(body) {
                log?("ignored by the server: \(reason)")
                if reason != "answered" { notTaken(event) }
            }
            failures = 0
            for other in skipped where countedRound.insert(other).inserted {
                failedRounds[other, default: 0] += 1
                // Three rounds in which the server took other events, but not this one.
                if failedRounds[other]! >= 3 {
                    let event = events.first { $0.key == other }?.payload
                    remove(other)
                    notTaken(event)
                }
            }
            return pump()
        case .response(let status, _, let retryAfter):
            log?("the server answered \(status), will retry")
            delay = min(max(0, (retryAfter ?? 0) * 1000), Self.maxRetryAfter)
            keep(key)
        case .offline:
            log?("offline, will retry")
            keep(key)
        case .lost:
            log?("no answer, will retry")
            if events.contains(where: { $0.key == key && $0.atMostOnce }) { remove(key) } else { keep(key) }
        }
        failures += 1
        // An idle connection the server had closed looks the same: worth another try right away.
        let soon = failures == 1 && delay == 0 && answer.isLost
        // What someone wrote is never what's dropped.
        for event in events.dropFirst(Self.maxQueued) where event.payload["type"] != .string("answer") { remove(event.key) }
        if delay > 0 { notBefore = clock.now() + delay }
        retry(after: soon ? 1000 : max(delay, Self.retryDelays[min(failures, Self.retryDelays.count) - 1]))
        endRound()
    }

    private func endRound() {
        // Only events the server failed on are left.
        if !skipped.isEmpty && failures == 0 { retry(after: Self.retryDelays[0]) }
        skipped = []
        countedRound = []
        if askingApple { return }
        let blocks = whenIdle
        whenIdle = []
        for block in blocks { block() }
    }

    private func retry(after delay: Double) {
        guard !events.isEmpty else { return }
        timer += 1
        let id = timer
        clock.after(delay, queue) { [weak self] in
            guard let self, self.timer == id else { return }
            self.pump()
        }
    }

    private func keep(_ key: String) {
        guard let event = events.first(where: { $0.key == key }), event.atMostOnce else { return }
        store.saveEvent(key, event.payload)
    }

    private func remove(_ key: String) {
        events.removeAll { $0.key == key }
        skipped.remove(key)
        failedRounds[key] = nil
        store.removeEvent(key)
    }

    // MARK: Tests, on the queue

    private func connectTests() {
        tests.host = Tests.Host(
            ask: { [weak self] query, done in
                guard let self else { return }
                let answered = Callback(run: done)
                self.transport.tests(query) { [weak self] data in
                    self?.queue.async { answered.run(data.flatMap { try? JSONDecoder().decode(JSON.self, from: $0) }) }
                }
            },
            unit: { [weak self] visits in
                guard let self, let state = self.state, !state.optedOut else { return nil }
                return visits ? self.session(at: self.clock.now()) : state.visitor.id
            },
            report: { [weak self] key, version, unit in
                guard let self else { return }
                self.seenTests.append((key, version, unit, self.clock.now()))
                self.tellSeenTests()
            },
            save: { [weak self] in self?.store.saveTests($0) },
            now: { [clock] in clock.now() },
            after: { [weak self] ms, block in
                guard let self else { return }
                let later = Callback<Void>(run: block)
                self.clock.after(ms, self.queue) { later.run(()) }
            },
            changed: { [testsChanged] in testsChanged() },
            log: { [log] in log?($0) }
        )
    }

    /// OpenRev counts who saw a test only in a visit it knows, so these come after its first screen or goal. And not
    /// while a link may still say who the visitor is: then they get a version of their own.
    private func tellSeenTests() {
        guard !seenTests.isEmpty, !holding, let begun, begun == session(at: clock.now()) else { return }
        let waiting = seenTests
        seenTests = []
        for test in waiting where test.unit == state?.visitor.id || test.unit == begun {
            record("tests", ["tests": .object([test.key: .string(test.version)]), "seenAt": .int(Int(test.time))], clock.now())
        }
    }

    // MARK: Forms

    /// What an app may show. It counts once it's open: countForm.
    func findForm(_ id: String, _ done: @escaping @Sendable (FormToShow) -> Void) {
        ready { [self] in
            guard load(), state?.optedOut == false else { return done(.unavailable) }
            transport.forms { [self] data in
                queue.async { [self] in
                    guard state?.optedOut == false, let form = data.flatMap({ OpenRev.Form.find(id, in: $0) }) else { return done(.unavailable) }
                    done(answeredForms.isOver(form, visit: session(at: clock.now())) ? .answered : .show(form))
                }
            }
        }
    }

    func countForm(_ form: OpenRev.Form) {
        let time = clock.now()
        queue.async { [self] in
            guard load(), state?.optedOut == false else { return }
            openForms[form.id] = (form, time)
            recordForm("shown", form, [:], time)
        }
    }

    /// OpenRev takes nothing faster, as programs fill in forms at once. One tap can be faster too, so that answer waits.
    private static let minAnswer = 700.0

    func answer(_ id: String, _ answers: [OpenRev.FormAnswer], completed: Bool, _ done: @escaping @Sendable (Bool) -> Void) {
        let time = clock.now()
        queue.async { [self] in
            // The one that's open now: the app may show a newer one while this waits.
            guard let shown = openForms[id] else { return done(false) }
            let early = Self.minAnswer - max(0, time - shown.1)
            guard early > 0, !answers.isEmpty else { return take(shown, answers, completed: completed, time, done) }
            clock.after(early, queue) { [self] in take(shown, answers, completed: completed, clock.now(), done) }
        }
    }

    private func take(_ shown: (OpenRev.Form, Double), _ answers: [OpenRev.FormAnswer], completed: Bool, _ time: Double, _ done: @Sendable (Bool) -> Void) {
        let (form, since) = shown
        guard load(), state?.optedOut == false, !answers.isEmpty,
            !answeredForms.isOver(form, visit: session(at: time)),
            recordForm("answer", form, ["ms": .int(Int(max(Self.minAnswer, time - since))), "completed": .bool(completed), "answers": .array(answers.map(\.json))], time)
        else { return done(false) }
        answeredForms.forms[form.id] = .init(visit: session(at: time), done: completed)
        store.saveForms(answeredForms)
        done(true)
    }

    /// An answer that OpenRev never takes doesn't count, so they can be asked again. Unless they answered more since.
    private func notTaken(_ payload: [String: JSON]?) {
        guard let payload, payload["type"] == .string("answer"), case .string(let id) = payload["formId"],
            !events.contains(where: { $0.payload["type"] == .string("answer") && $0.payload["formId"] == payload["formId"] })
        else { return }
        if answeredForms.forms[id]?.done == true, payload["completed"] != .bool(true) { return }
        answeredForms.forms[id] = nil
        store.saveForms(answeredForms)
    }

    @discardableResult
    private func recordForm(_ type: String, _ form: OpenRev.Form, _ data: [String: JSON], _ time: Double) -> Bool {
        // OpenRev takes an answer only in a visit it knows, and back after half an hour, none has begun yet.
        if begun != session(at: time) { record("pageview", [:], time) }
        return record(type, data.merging(["formId": .string(form.id), "version": .int(form.version)]) { $1 }, time)
    }

    private static func isAboutForm(_ type: String) -> Bool { type == "shown" || type == "answer" }

    private static func beginsVisit(_ type: String) -> Bool { type == "pageview" || type == "goal" }

    // MARK: Helpers

    private static func newId() -> String { UUID().uuidString.lowercased() }

    /// The same as the server accepts.
    static func isId(_ id: String) -> Bool {
        (8...64).contains(id.utf8.count)
            && id.utf8.allSatisfy {
                (UInt8(ascii: "0")...UInt8(ascii: "9")).contains($0) || (UInt8(ascii: "a")...UInt8(ascii: "z")).contains($0)
                    || (UInt8(ascii: "A")...UInt8(ascii: "Z")).contains($0) || $0 == UInt8(ascii: "_") || $0 == UInt8(ascii: "-")
            }
    }

    /// OpenRev answers with a JSON object. A Wi-Fi sign-in page answers 200 too, but with HTML.
    private static func isObject(_ body: Data) -> Bool {
        if case .object = try? JSONDecoder().decode(JSON.self, from: body) { return true }
        return false
    }

    /// The server failed on this event, or something in front of it (a firewall) blocks it.
    private static func failsAlone(_ status: Int, _ body: Data) -> Bool {
        status == 500 || (400..<500).contains(status) && status != 408 && status != 429 && !isObject(body)
    }

    /// A screen's name as part of an address: "What's new?" isn't the start of a query.
    private static func encoded(_ path: String) -> String {
        path.replacingOccurrences(of: "%", with: "%25").replacingOccurrences(of: "?", with: "%3F").replacingOccurrences(of: "#", with: "%23")
    }

    private static func refusal(_ body: Data) -> String? {
        guard case .object(let answer) = try? JSONDecoder().decode(JSON.self, from: body), answer["ok"] == .bool(false) else { return nil }
        if case .string(let reason) = answer["reason"] { return reason }
        return "no reason given"
    }

    private func text(_ value: JSON?) -> String {
        if case .string(let text) = value { return text }
        return ""
    }
}

/// Something made on the client's queue that only runs there.
private struct Callback<Value>: @unchecked Sendable {
    let run: (Value) -> Void
}
