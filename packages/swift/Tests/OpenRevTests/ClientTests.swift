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

    /// Apple, answering when the test says so.
    private final class FakeApple: @unchecked Sendable {
        private let lock = NSLock()
        private var waiting: [@Sendable ([String: JSON]) -> Void] = []
        private var count = 0
        var asked: Int { lock.withLock { count } }
        var source: InstallSource { { _, done in self.lock.withLock { self.count += 1; self.waiting.append(done) } } }

        func answer(_ facts: [String: JSON]) {
            let blocks = lock.withLock { defer { waiting = [] }; return waiting }
            for block in blocks { block(facts) }
        }
    }

    private func installs(_ app: FakeApp) -> [[String: JSON]] { app.server.events.filter { $0["type"]?.text == "install" } }

    func testReportsAnInstallOnceWithWhatAppleSays() {
        let app = FakeApp()
        let apple = FakeApple()
        app.launch(install: apple.source)
        app.client.screen("Home")
        app.settle()
        XCTAssertEqual(app.server.events.map { $0["type"]?.text }, ["pageview"], "the install waits for Apple, screens don't")
        apple.answer(["reinstall": .bool(true), "appleToken": .string("token")])
        app.settle()
        let install = installs(app).first?["install"]?.fields
        XCTAssertEqual(install?["reinstall"], .bool(true))
        XCTAssertEqual(install?.keys.sorted(), ["appleToken", "id", "reinstall"], "no dates leave the phone")
        XCTAssertEqual(install?["appleToken"]?.text, "token")
        XCTAssertTrue(Client.isId(install?["id"]?.text ?? ""))
        app.kill()
        app.launch(install: apple.source)
        app.client.screen("Home")
        app.settle()
        XCTAssertEqual(installs(app).count, 1, "once")
        XCTAssertEqual(apple.asked, 1)
    }

    func testALinkThatNamesTheVisitorReportsTheInstallAgain() {
        let app = FakeApp()
        app.launch(install: { $1(["appleToken": .string("token")]) })
        app.settle()
        for _ in 0..<2 { app.client.handleURL("https://example.com/open?_or_vid=visitor-web-0001") }
        app.settle()
        let sent = installs(app)
        XCTAssertEqual(sent.count, 2)
        XCTAssertEqual(sent.last?["visitorId"]?.text, "visitor-web-0001")
        XCTAssertEqual(Set(sent.map { $0["install"]?.fields?["id"]?.text }).count, 1)
        XCTAssertEqual(sent.map { $0["install"]?.fields?["appleToken"]?.text }, ["token", nil], "Apple's token is for one use")
    }

    func testTheInstallLeavesTheCampaignToTheNextEvent() {
        let app = FakeApp()
        app.launch(install: { $1([:]) })
        app.settle()
        app.client.handleURL("https://example.com/open?_or_vid=visitor-web-0001&utm_source=email")
        app.client.screen("Home")
        app.client.screen("Next")
        app.settle()
        XCTAssertEqual(
            app.server.events.map { $0["href"]?.text },
            ["/", "/?utm_source=email", "/Home?utm_source=email", "/Next"].map { "app://com.example.app" + $0 })
        XCTAssertEqual(Set(app.server.events.dropFirst().map { $0["sessionId"]?.text }).count, 1, "the same visit")
    }

    func testAnAppThatHadTheSDKBeforeReportsNoInstall() {
        let app = FakeApp()
        app.launch()
        app.kill()
        app.launch(install: { $1([:]) })
        app.settle()
        XCTAssertEqual(installs(app).count, 0)
    }

    func testAnInstallCountsWhenTheyOptIn() {
        let app = FakeApp()
        app.server.mode = "offline"
        app.launch(install: { $1([:]) })
        app.settle()
        app.client.setOptOut(true)
        app.settle()
        app.kill()
        app.server.mode = "ok"
        let apple = FakeApple()
        // An update of the app meanwhile changes nothing: the first launch saw the install.
        app.launch(install: apple.source, installedAt: nil)
        XCTAssertEqual(apple.asked, 0, "Apple isn't asked while they're opted out")
        XCTAssertEqual(app.server.events.count, 0)
        app.client.setOptOut(false)
        app.settle()
        apple.answer([:])
        app.settle()
        XCTAssertEqual(installs(app).count, 1)
    }

    func testAShortFirstVisitStillReportsTheInstall() {
        let app = FakeApp()
        let apple = FakeApple()
        app.launch(hold: 2000, install: apple.source)
        app.client.screen("Home")
        app.settle()
        XCTAssertEqual(apple.asked, 1, "Apple is asked before the wait for a link is over")
        app.client.background()
        let box = Box()
        app.client.idle { box.id = "idle" }
        app.settle()
        XCTAssertNil(box.id, "iOS has to give the app time until Apple answered")
        apple.answer([:])
        app.settle()
        XCTAssertEqual(installs(app).count, 1)
        XCTAssertEqual(box.id, "idle")
    }

    func testAnInstallSurvivesAnOptOutWhileTheStorageIsLocked() throws {
        let app = FakeApp()
        app.server.mode = "offline"
        app.launch(install: { $1([:]) })
        app.settle()
        app.kill()
        app.server.mode = "ok"
        let state = app.folder.appendingPathComponent("state.json")
        let saved = try Data(contentsOf: state)
        try FileManager.default.removeItem(at: state)
        try FileManager.default.createDirectory(at: state, withIntermediateDirectories: false)  // exists, but can't be read
        app.launch(install: { $1([:]) })
        app.client.setOptOut(true)
        app.settle()
        try FileManager.default.removeItem(at: state)
        try saved.write(to: state)
        app.client.screen("Secret")
        app.settle()
        XCTAssertEqual(app.server.events.count, 0)
        app.client.setOptOut(false)
        app.settle()
        XCTAssertEqual(installs(app).count, 1)
    }

    func testWhatWasLeftForAnotherWebsiteIsDropped() {
        let app = FakeApp()
        app.server.mode = "offline"
        app.launch()
        app.client.track("old", nil)
        app.settle()
        app.kill()
        app.server.mode = "ok"
        app.launch(info: FakeApp.info(websiteId: "site5678"))
        app.client.track("new", nil)
        app.settle()
        XCTAssertEqual(app.server.names, ["new"])
    }

    func testTellsInstallsFromUpdatesAndReinstalls() {
        let app = FakeApp()
        app.launch(install: { $1([:]) }, installedAt: nil)
        app.settle()
        XCTAssertEqual(installs(app).count, 0, "an update brought the SDK")
        let day = Date(timeIntervalSince1970: 1_750_000_000)
        XCTAssertFalse(Install.isUpdate(installed: day, updated: day + 60))
        XCTAssertTrue(Install.isUpdate(installed: day, updated: day + 3600))
        XCTAssertFalse(Install.isReinstall(installed: day, firstGot: day - 3600))
        XCTAssertTrue(Install.isReinstall(installed: day, firstGot: day - 30 * 86_400))
    }

    #if os(iOS) && !targetEnvironment(macCatalyst)
    func testKnowsWhenTheAppWasInstalled() {
        guard let installed = Install.date() else { return XCTFail("the dates of the app's folders can't be read") }
        XCTAssertGreaterThan(installed.timeIntervalSince1970, 1_600_000_000)
        XCTAssertLessThanOrEqual(installed.timeIntervalSinceNow, 1)
    }
    #endif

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

    /// What's called on the SDK's own queue, like a log function, may ask for a version there.
    func testAVersionCanBeAskedForOnTheSDKsQueue() {
        let app = FakeApp()
        app.launch()
        let client = app.client!
        let answered = expectation(description: "answered")
        client.queue.async {
            XCTAssertEqual(client.version("never-asked-before"), "original")
            client.finishWriting()
            answered.fulfill()
        }
        wait(for: [answered], timeout: 5)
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
