import XCTest

/// The shapes a window can have on iPad.
final class PadWindowUITests: AppTestCase {
    /// As wide as the screen, once a test made the window smaller.
    private var screen: CGFloat?
    private lazy var settings = XCUIApplication(bundleIdentifier: "com.apple.Preferences")

    /// iPadOS remembers a window's size, so a test that stops halfway must not leave a small one to the next.
    override func tearDown() async throws {
        try await super.tearDown()
        guard let screen else { return }
        settings.terminate()
        app.activate()
        if !isFull { fillScreen(screen) }
    }

    /// Every row of the sidebar leads to its own screen, also the ones added later.
    func testSidebarOpensEverything() throws {
        try XCTSkipUnless(isPad, "Only iPad has a sidebar")
        try open(environment: ["DEMO": "1"])
        wait(element("headline"), 70)
        // All at once: looking for each row by itself takes minutes.
        var rows: [(name: String, frame: CGRect)] = []
        func collect(_ part: any XCUIElementSnapshot) {
            if part.identifier.hasPrefix("section-"), !rows.contains(where: { $0.name == part.identifier }) { rows.append((part.identifier, part.frame)) }
            part.children.forEach(collect)
        }
        collect(try app.collectionViews.containing(.any, identifier: "section-today").firstMatch.snapshot())
        XCTAssertGreaterThanOrEqual(rows.count, 14, "\(rows)")
        // Today is open already, so it comes last.
        for row in rows.dropFirst() + rows.prefix(1) {
            XCTAssertTrue(app.frame.contains(row.frame), "\(row.name) is below the edge")
            app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: row.frame.midX, dy: row.frame.midY)).tap()
            let title = row.name.split(separator: "-").last.map { $0.capitalized } ?? ""
            XCTAssertTrue(app.navigationBars[title].waitForExistence(timeout: 30), "\(title) didn't open")
        }
    }

    func testPortrait() throws {
        try XCTSkipUnless(isPad, "Only iPad has a sidebar")
        XCUIDevice.shared.orientation = .portrait
        try open(as: key("OWNER_TOKEN"))
        wait(element("headline"), 70)
        shot("portrait-today")
        go(to: "reports")
        wait(element("chart"), 70)
        shot("portrait-reports")
    }

    /// As narrow as a phone: tabs instead of the sidebar, and back again.
    func testNarrowWindow() throws {
        try XCTSkipUnless(isPad, "Only iPad has windows")
        try open(as: key("OWNER_TOKEN"))
        go(to: "reports")
        wait(element("chart"), 70)
        let screen = app.frame.width
        self.screen = screen
        let corner = app.coordinate(withNormalizedOffset: CGVector(dx: 0.997, dy: 0.996))
        corner.press(forDuration: 0.3, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.95)), withVelocity: .slow, thenHoldForDuration: 0.5)
        shot("narrow-reports")
        wait(app.tabBars.firstMatch, 20)
        // The same screen as before, at another size.
        wait(element("chart"), 70)
        app.tabBars.buttons["Today"].tap()
        wait(element("headline"), 70)
        shot("narrow-today")

        // iPadOS remembers the size, so the next tests need the whole screen back. It must bring the sidebar back too.
        fillScreen(screen)
        XCTAssertTrue(isFull, "The window didn't fill the screen again: \(app.frame)")
        wait(element("section-reports"), 20)
        wait(element("headline"), 20)
        shot("wide-again")
    }

    /// About half the screen, with another app's window next to it.
    func testBesideAnotherApp() throws {
        try XCTSkipUnless(isPad, "Only iPad shows two apps")
        try open(as: key("OWNER_TOKEN"))
        go(to: "reports")
        wait(element("chart"), 70)
        let screen = app.frame.width
        self.screen = screen
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.997, dy: 0.996))
            .press(forDuration: 0.3, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.75, dy: 0.98)), withVelocity: .slow, thenHoldForDuration: 0.5)
        shot("split-half")
        XCTAssertLessThan(app.frame.width, screen * 0.8, "The window is still as wide as the screen")
        settings.activate()
        XCTAssertTrue(settings.wait(for: .runningForeground, timeout: 20))
        Thread.sleep(forTimeInterval: 2)
        // It opens over the whole screen. Narrower than the app's window, it leaves some of that to see.
        settings.coordinate(withNormalizedOffset: CGVector(dx: 0.997, dy: 0.996))
            .press(forDuration: 0.3, thenDragTo: settings.coordinate(withNormalizedOffset: CGVector(dx: 0.67, dy: 0.7)), withVelocity: .slow, thenHoldForDuration: 0.5)
        shot("split-settings")
        // Both are on the screen, and this one still shows its report.
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 10), "The other app took the whole screen")
        XCTAssertTrue(element("chart").exists)
        app.activate()
        go(to: "today")
        wait(element("headline"), 70)
        shot("split-today")
        settings.terminate()
        fillScreen(screen)
        XCTAssertTrue(isFull, "The window didn't fill the screen again: \(app.frame)")
    }

    private var isFull: Bool { app.frame.width > 1200 }

    /// The ways iPadOS has for it, until one worked.
    private func fillScreen(_ screen: CGFloat) {
        // The window is in the middle, but its coordinates begin at the screen's corner.
        let left = (screen - app.frame.width) / 2
        func point(_ x: CGFloat, _ y: CGFloat) -> XCUICoordinate { app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: left + x, dy: y)) }
        let ways: [(String, () -> Void)] = [
            ("two taps on the top edge", { point(self.app.frame.width * 0.8, 10).doubleTap() }),
            ("the green button", {
                // The three dots grow into buttons first.
                point(41, 53).tap()
                self.shot("window-buttons")
                point(84, 53).tap()
            }),
            ("a flick to the top", {
                let bar = self.app.frame.width * 0.8
                point(bar, 14).press(forDuration: 0.1, thenDragTo: point(bar, 400), withVelocity: .slow, thenHoldForDuration: 0.3)
                point(bar, 400).press(forDuration: 0.1, thenDragTo: point(bar, 0), withVelocity: .fast, thenHoldForDuration: 0)
            }),
        ]
        for (name, way) in ways where !isFull {
            way()
            Thread.sleep(forTimeInterval: 2)
            XCTContext.runActivity(named: "After \(name) the window is \(app.frame)") { _ in }
        }
    }
}
