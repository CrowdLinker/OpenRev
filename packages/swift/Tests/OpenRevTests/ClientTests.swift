import Foundation
import XCTest

@testable import OpenRev

final class ClientTests: XCTestCase {
    func testALinkThatArrivesAfterTheFirstScreenStillOwnsIt() {
        let app = FakeApp()
        app.launch(hold: 1000)
        app.client.identify(userId: "usr_1", email: nil, name: nil, image: nil, props: nil)
        app.client.screen("Home")
        app.settle()
        XCTAssertEqual(app.server.requests, 0, "events wait for the link")
        app.client.handleURL("https://example.com/open?_or_vid=visitor-web-0001&utm_source=website")
        app.wait(1000)
        XCTAssertEqual(app.server.events.map { $0["visitorId"]?.text }, ["visitor-web-0001", "visitor-web-0001"])
        XCTAssertEqual(app.server.events.map { $0["href"]?.text }, ["app://com.example.app/?utm_source=website", "app://com.example.app/Home"])
        XCTAssertEqual(Set(app.server.events.map { $0["sessionId"]?.text }).count, 1)
    }

    func testASlowLaunchStillWaitsForTheLink() {
        let app = FakeApp()
        app.launch(hold: 1000, inFront: false)
        app.client.identify(userId: "usr_1", email: nil, name: nil, image: nil, props: nil)
        app.wait(4000)
        app.client.foreground()
        app.wait(900)
        app.client.screen("Home")
        app.wait(500)
        XCTAssertEqual(app.server.requests, 0, "events wait for the link")
        app.client.handleURL("https://example.com/open?_or_vid=visitor-web-0001")
        app.wait(500)
        XCTAssertEqual(app.server.events.map { $0["visitorId"]?.text }, ["visitor-web-0001", "visitor-web-0001"])
    }

    func testAnAppLaunchedInTheBackgroundSendsItsEvents() {
        let app = FakeApp()
        app.launch(hold: 1000, inFront: false)
        app.client.track("synced", nil)
        app.wait(10_000)
        XCTAssertEqual(app.server.names, ["synced"])
    }

    func testEventsMadeWhileWaitingForALinkSurviveAKill() {
        let app = FakeApp()
        app.launch(hold: 1000)
        app.client.screen("Home")
        app.client.finishWriting()
        app.kill()
        app.launch()
        XCTAssertEqual(app.server.names, ["app://com.example.app/Home"])
    }

    private final class Box: @unchecked Sendable { var id: String? }

    func testTheVisitorIdWaitsForTheLink() {
        let app = FakeApp()
        app.launch(hold: 1000)
        let box = Box()
        app.client.visitorId { box.id = $0 }
        app.settle()
        XCTAssertNil(box.id)
        app.client.handleURL("https://example.com/open?_or_vid=visitor-web-0001")
        app.wait(1000)
        XCTAssertEqual(box.id, "visitor-web-0001")
    }

    func testALinkWithoutACampaignLeavesTheOneAHeldEventCarries() {
        let app = FakeApp()
        app.launch(url: "https://example.com/open?utm_source=email", hold: 1000)
        app.client.screen("Home")
        app.client.handleURL("https://example.com/open?_or_vid=visitor-web-0001")
        app.wait(1000)
        XCTAssertEqual(app.server.events.map { $0["href"]?.text }, ["app://com.example.app/Home?utm_source=email"])
        XCTAssertEqual(app.server.events.map { $0["visitorId"]?.text }, ["visitor-web-0001"])
    }

    func testOptingOutWhileTheStorageIsLockedIsRemembered() throws {
        let app = FakeApp()
        app.launch()
        app.client.screen("Home")
        app.settle()
        app.kill()
        let state = app.folder.appendingPathComponent("state.json")
        let saved = try Data(contentsOf: state)
        try FileManager.default.removeItem(at: state)
        try FileManager.default.createDirectory(at: state, withIntermediateDirectories: false)  // exists, but can't be read
        app.launch()
        app.client.setOptOut(true)
        app.settle()
        try FileManager.default.removeItem(at: state)
        try saved.write(to: state)
        app.client.screen("Secret")
        app.settle()
        app.kill()
        app.launch()
        app.client.screen("Secret")
        app.settle()
        XCTAssertEqual(app.server.names, ["app://com.example.app/Home"])
    }

    func testANameAmongThePropertiesIsKept() {
        let app = FakeApp()
        app.launch()
        app.client.identify(userId: "usr_1", email: nil, name: nil, image: nil, props: .object(["name": .string("Ada")]))
        app.settle()
        XCTAssertEqual(app.server.events.first?["props"]?.fields?["name"]?.text, "Ada")
    }

    func testRespectsRetryAfter() {
        let app = FakeApp()
        app.launch()
        app.server.mode = "503"
        app.server.retryAfter = 120
        app.client.track("a", nil)
        app.settle()
        app.server.mode = "ok"
        app.client.track("b", nil)
        app.wait(119_000)
        XCTAssertEqual(app.server.requests, 1)
        app.wait(2_000)
        XCTAssertEqual(app.server.names, ["a", "b"])
    }

    func testAMovedClockCannotStopSending() {
        let app = FakeApp()
        app.launch()
        app.server.mode = "503"
        app.server.retryAfter = 120
        app.client.track("a", nil)
        app.settle()
        app.server.mode = "ok"
        app.time.now -= 365 * 86_400_000
        app.client.track("b", nil)
        app.settle()
        XCTAssertEqual(app.server.names, ["a", "b"])
    }

    func testDropsAnEventTheServerKeepsFailingOn() {
        let app = FakeApp()
        app.launch()
        app.server.poison = "bad"
        app.client.track("bad", nil)
        for name in ["a", "b", "c"] {
            app.client.track(name, nil)
            app.settle()
        }
        let before = app.server.requests
        app.client.track("d", nil)
        app.settle()
        XCTAssertEqual(app.server.requests, before + 1, "the bad event is gone")
        XCTAssertEqual(app.server.names, ["a", "b", "c", "d"])
    }

    func testAnOutageLosesNothing() {
        let app = FakeApp()
        app.launch()
        app.server.mode = "500"
        for i in 0..<10 { app.client.track("e\(i)", nil) }
        app.wait(3_600_000)
        app.server.mode = "ok"
        app.wait(300_000)
        XCTAssertEqual(app.server.names, (0..<10).map { "e\($0)" })
    }

    func testABurstIsNotCutToTheOfflineLimit() {
        let app = FakeApp()
        app.launch()
        for i in 0..<200 { app.client.track("e\(i)", nil) }
        app.settle()
        XCTAssertEqual(app.server.names, (0..<200).map { "e\($0)" })
    }

    func testCallsFromManyThreadsAreAllCountedOnce() {
        let app = FakeApp()
        app.launch()
        DispatchQueue.concurrentPerform(iterations: 300) { i in app.client.track("e\(i)", nil) }
        app.settle()
        XCTAssertEqual(Set(app.server.names).count, 300)
        XCTAssertEqual(app.server.events.count, 300)
        XCTAssertEqual(Set(app.server.events.map { $0["sessionId"]?.text }).count, 1)
    }

    func testDamagedFilesDontStopTracking() throws {
        let app = FakeApp()
        app.launch()
        app.server.mode = "offline"
        app.client.track("kept", nil)
        app.settle()
        app.kill()
        try Data("{".utf8).write(to: app.folder.appendingPathComponent("events/000000000000-broken.json"))
        app.server.mode = "ok"
        app.launch()
        XCTAssertEqual(app.server.names, ["kept"])
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: app.folder.appendingPathComponent("events").path), [])
        app.kill()
        try Data("not json".utf8).write(to: app.folder.appendingPathComponent("state.json"))
        app.launch()
        app.client.track("again", nil)
        app.settle()
        XCTAssertEqual(app.server.names, ["kept", "again"])
    }

    func testAFolderThatCannotBeWrittenDoesntStopTracking() throws {
        let app = FakeApp()
        try Data().write(to: app.folder)  // a file where the folder should be
        app.launch()
        app.client.track("a", nil)
        app.settle()
        XCTAssertEqual(app.server.names, ["a"])
    }

    func testPropertyValues() {
        enum Plan { case pro }
        let missing: String? = nil
        let present: Int? = 3
        XCTAssertEqual(JSON.property("a"), .string("a"))
        XCTAssertEqual(JSON.property(true), .bool(true))
        XCTAssertEqual(JSON.property(3), .int(3))
        XCTAssertEqual(JSON.property(9.5), .double(9.5))
        XCTAssertEqual(JSON.property(Float(0.1)), .double(0.1))
        XCTAssertEqual(JSON.property(Double.nan), .string("nan"))
        XCTAssertEqual(JSON.property(9_007_199_254_740_993), .string("9007199254740993"))
        XCTAssertEqual(JSON.property(Plan.pro), .string("pro"))
        XCTAssertEqual(JSON.property(missing as Any), .null)
        XCTAssertEqual(JSON.property(present as Any), .int(3))
        XCTAssertEqual(JSON.property(String(repeating: "x", count: 5000)), .string(String(repeating: "x", count: 1000)))
    }

    func testAddresses() {
        XCTAssertEqual(OpenRev.endpoint("https://analytics.example.com//")?.absoluteString, "https://analytics.example.com/api/events")
        XCTAssertEqual(OpenRev.endpoint(" http://localhost:3000/stats ")?.absoluteString, "http://localhost:3000/stats/api/events")
        for bad in ["", "analytics.example.com", "ftp://example.com", "https://"] { XCTAssertNil(OpenRev.endpoint(bad), bad) }
    }

    func testThePrivacyManifestIsInThePackage() throws {
        let file = try XCTUnwrap(Bundle.module.url(forResource: "PrivacyInfo", withExtension: "xcprivacy"))
        let manifest = try XCTUnwrap(PropertyListSerialization.propertyList(from: Data(contentsOf: file), format: nil) as? [String: Any])
        XCTAssertEqual(manifest["NSPrivacyTracking"] as? Bool, false)
    }
}
