import XCTest

/// The shapes a window can have on iPad.
final class PadWindowUITests: AppTestCase {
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
        fillScreen()
        XCTAssertGreaterThan(app.frame.width, screen.width * 0.95, "The window didn't fill the screen again")
        wait(element("section-reports"), 20)
        wait(element("headline"), 20)
        shot("wide-again")
    }

    private var screen: CGRect { XCUIApplication(bundleIdentifier: "com.apple.springboard").frame }

    /// The ways iPadOS has for it: a double tap on the bar, or pulling the window to the top edge.
    private func fillScreen() {
        let bar = app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: app.frame.width * 0.85, dy: 52))
        bar.doubleTap()
        Thread.sleep(forTimeInterval: 2)
        guard app.frame.width < screen.width * 0.95 else { return }
        let top = XCUIApplication(bundleIdentifier: "com.apple.springboard").coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0))
        bar.press(forDuration: 0.2, thenDragTo: top, withVelocity: .fast, thenHoldForDuration: 0.6)
        Thread.sleep(forTimeInterval: 2)
    }
}
