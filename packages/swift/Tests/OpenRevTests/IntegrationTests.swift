import Foundation
import XCTest
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

@testable import OpenRev

/// Sends events over HTTP to a real OpenRev, and reads them back from its reports. Runs when `OPENREV_E2E_URL` is set:
/// see scripts/sdk-e2e.mjs.
final class IntegrationTests: XCTestCase {
    private struct Visitor: Decodable {
        struct Session: Decodable { let hostname, source, os, device, browser, version: String?; let campaign: String?; let duration: Double }
        struct Payment: Decodable { let amount: Int }
        let id: String
        let user, email: String?
        let sessions: [Session]
        let pages, goals: [String]
        let payments: [Payment]
    }
    private struct Site: Decodable { let websiteId: String }

    private var base = ""

    override func setUp() async throws {
        guard let url = ProcessInfo.processInfo.environment["OPENREV_E2E_URL"] else { throw XCTSkip("OPENREV_E2E_URL isn't set") }
        base = url
        _ = try await get("network?mode=ok")
    }

    func testThePublicFunctionsReachTheReports() async throws {
        let user = "usr-\(UUID().uuidString.prefix(8).lowercased())"
        let site = try await get("site", as: Site.self).websiteId
        _ = try await get("web-visit?visitor=web-\(user)")

        // A new install, also when the tests ran on this computer before.
        let test = "io.github.crowdlinker.openrev.test"
        try? FileManager.default.removeItem(at: Store.defaultFolder(app: Bundle.main.bundleIdentifier ?? test))
        OpenRev.track("too_early")  // before start: ignored
        OpenRev.start(host: base, websiteId: site, appId: test, appVersion: "3.2.1", debug: true)
        OpenRev.start(host: "https://other.example.com", websiteId: "other")  // twice: ignored
        OpenRev.identify(userId: user, email: "\(user)@example.com", name: "Ada", properties: ["plan": "free"])
        OpenRev.screen("Home")
        // iOS hands over the link after the first screen.
        OpenRev.handleURL(URL(string: "example://open?_or_vid=web-\(user)&utm_source=website&utm_campaign=download-page")!)
        OpenRev.track("subscribed", ["plan": "pro", "seats": 3])
        let visitorId = await OpenRev.visitorId()
        let sessionId = await OpenRev.sessionId()
        XCTAssertEqual(visitorId, "web-\(user)", "a new install takes the website's visitor")
        XCTAssertNotNil(sessionId)

        let seen = try await eventually(user) { $0.goals == ["subscribed"] }
        _ = try await get("pay?user=\(user)")
        let paid = try await eventually(user) { !$0.payments.isEmpty }
        XCTAssertEqual(paid.payments.map(\.amount), [2900])
        XCTAssertEqual(seen.id, visitorId)
        XCTAssertEqual(seen.email, "\(user)@example.com")
        XCTAssertEqual(seen.pages, ["/", "/download", "/Home"])
        let app = try XCTUnwrap(seen.sessions.first { $0.hostname == "io.github.crowdlinker.openrev.test" })
        XCTAssertEqual(seen.sessions.count, 2)
        XCTAssertEqual(app.campaign, "download-page")
        XCTAssertEqual(app.browser, "App")
        XCTAssertEqual(app.version, "3.2.1")
        #if os(macOS)
        XCTAssertEqual(app.os, "macOS")
        XCTAssertEqual(app.device, "desktop")
        #elseif os(iOS)
        XCTAssertEqual(app.os, Device.model.hasPrefix("iPad") ? "iPadOS" : "iOS")
        XCTAssertEqual(app.device, Device.model.hasPrefix("iPad") ? "tablet" : "mobile")
        #endif
    }

    /// The first thing an app does can be a form: it's in the results, and the same person isn't asked again.
    func testAFormIsAnsweredOnce() async throws {
        struct Results: Decodable { let id: String; let shown, responses, completed: Int }
        let site = try await get("site", as: Site.self).websiteId
        let before = try await get("form", as: Results.self)
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("openrev-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let info = AppInfo(websiteId: site, appId: "io.github.crowdlinker.openrev.test", version: "1.0", os: "ios", osVersion: "17.4", device: "phone")
        func launch() -> Client {
            let client = Client(info: info, store: Store(folder: folder), transport: HTTPTransport(endpoint: OpenRev.endpoint(base)!, websiteId: site, userAgent: Device.userAgent(info)))
            client.start(hold: 0)
            return client
        }
        func find(_ client: Client) async -> FormToShow { await withCheckedContinuation { done in client.findForm(before.id) { done.resume(returning: $0) } } }
        let client = launch()
        _ = await find(client)  // never opened: it must not count
        guard case .show(let form) = await find(client) else { return XCTFail("no form") }
        client.countForm(form)
        XCTAssertEqual(form.questions.map(\.type), [.one, .stars])
        try await Task.sleep(nanoseconds: 1_000_000_000)  // OpenRev refuses what no person can do
        let answers: [OpenRev.FormAnswer] = [.choices(form.questions[0].id, ["other"], other: "A bus"), .score(form.questions[1].id, 4)]
        let taken = await withCheckedContinuation { done in client.answer(form.id, answers, completed: true) { done.resume(returning: $0) } }
        XCTAssertTrue(taken)
        var after = before
        for _ in 0..<50 where after.responses == before.responses {
            try await Task.sleep(nanoseconds: 200_000_000)
            after = try await get("form", as: Results.self)
        }
        XCTAssertEqual([after.shown, after.responses, after.completed], [before.shown + 1, before.responses + 1, before.completed + 1])
        let again = await find(launch())
        XCTAssertEqual(again, .answered)
    }

    /// OpenRev calculates the same versions, and counts everyone who saw the test, once.
    func testVersionsAreTheServersAndCount() async throws {
        struct Counts: Decodable, Equatable { var original, new, wrong: Int }
        let site = try await get("site", as: Site.self).websiteId
        var expected = try await get("tests", as: Counts.self)
        for _ in 0..<12 {
            let folder = FileManager.default.temporaryDirectory.appendingPathComponent("openrev-" + UUID().uuidString)
            defer { try? FileManager.default.removeItem(at: folder) }
            var info = FakeApp.info
            info.websiteId = site
            info.appId = "io.github.crowdlinker.openrev.test"
            let client = Client(
                info: info, store: Store(folder: folder),
                transport: HTTPTransport(endpoint: try XCTUnwrap(OpenRev.endpoint(base)), websiteId: site, userAgent: "openrev-swift/test"))
            client.start(hold: 0)
            await withCheckedContinuation { done in client.testsReady(10_000) { done.resume() } }
            XCTAssertTrue(client.isOn("new-books"))
            client.seen("paywall")
            client.seen("paywall")
            if client.version("paywall") == "new" { expected.new += 1 } else { expected.original += 1 }
            client.screen("Paywall")
            await idle(client)
        }
        let counted = try await get("tests", as: Counts.self)
        XCTAssertEqual(counted, expected)
    }

    /// The network goes away, comes back without answers, and the app is killed in between: every event counts once.
    func testABadNetworkAndAKilledAppLoseAndDoubleNothing() async throws {
        let user = "usr-\(UUID().uuidString.prefix(8).lowercased())"
        let site = try await get("site", as: Site.self).websiteId
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("openrev-" + user)
        defer { try? FileManager.default.removeItem(at: folder) }
        func launch() throws -> Client {
            var info = FakeApp.info
            info.websiteId = site
            info.appId = "io.github.crowdlinker.openrev.test"
            let client = Client(
                info: info, store: Store(folder: folder),
                transport: HTTPTransport(endpoint: try XCTUnwrap(OpenRev.endpoint(base)), websiteId: site, userAgent: "openrev-swift/test"))
            client.start(hold: 0)
            return client
        }

        var client = try launch()
        client.identify(userId: user, email: nil, name: nil, image: nil, props: nil)
        client.screen("One")
        await idle(client)
        _ = try await get("network?mode=down")
        client.screen("Two")
        client.track("offline", nil)
        await idle(client)
        _ = try await get("network?mode=lose")
        client = try launch()  // the old one is gone: its queue is on disk
        client.screen("Three")
        await idle(client)
        client = try launch()
        _ = try await get("network?mode=ok")
        client.screen("Four")
        await idle(client)

        let seen = try await eventually(user) { $0.pages.last == "/Four" }
        XCTAssertEqual(seen.pages, ["/One", "/Two", "/Three", "/Four"])
        XCTAssertEqual(seen.goals, ["offline"])
        XCTAssertEqual(seen.sessions.count, 1)
    }

    private func idle(_ client: Client) async {
        await withCheckedContinuation { done in client.idle { done.resume() } }
    }

    private func eventually(_ user: String, _ ready: (Visitor) -> Bool) async throws -> Visitor {
        for _ in 0..<50 {
            if let visitor = try await get("visitor?user=\(user)", as: Visitor?.self), ready(visitor) { return visitor }
            try await Task.sleep(nanoseconds: 200_000_000)
        }
        let last = try await get("visitor?user=\(user)", as: Visitor?.self)
        let visitor = try XCTUnwrap(last, "OpenRev has no visitor \(user)")
        XCTAssertTrue(ready(visitor), "the reports never showed what was expected: goals \(visitor.goals), pages \(visitor.pages)")
        return visitor
    }

    private func get(_ path: String) async throws -> Data {
        try await URLSession.shared.data(from: XCTUnwrap(URL(string: "\(base)/e2e/\(path)"))).0
    }

    private func get<T: Decodable>(_ path: String, as type: T.Type) async throws -> T {
        try await JSONDecoder().decode(type, from: get(path))
    }
}
