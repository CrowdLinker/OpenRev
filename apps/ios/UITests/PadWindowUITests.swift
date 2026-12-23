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
    }
}
