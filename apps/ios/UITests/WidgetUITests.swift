import XCTest

final class WidgetUITests: AppTestCase {
    func testEverySizeLight() throws { try gallery("light") }
    func testEverySizeDark() throws { try gallery("dark") }
    /// No amount can be read on a locked phone.
    func testEverySizeLocked() throws { try gallery("locked", ["LOCKED": "1"]) }

    private func gallery(_ look: String, _ more: [String: String] = [:]) throws {
        try open(as: key("OWNER_TOKEN"), environment: ["WIDGETS": "1", "LOOK": look].merging(more) { $1 })
        wait(element("widgets"), 70)
        shot("widgets-\(look)-1")
        app.swipeUp()
        shot("widgets-\(look)-2")
    }

    /// A real widget on the home screen reads the server by itself.
    func testOnTheHomeScreen() throws {
        try XCTSkipIf(isPad, "The same on every device")
        try open(as: key("OWNER_TOKEN"), environment: ["LIVE": "1"])
        wait(element("headline"), 70)
        XCUIDevice.shared.press(.home)
        let home = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        home.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.72)).press(forDuration: 2.5)
        let edit = home.buttons["Edit"].firstMatch
        if edit.waitForExistence(timeout: 15) { edit.tap() }
        wait(home.buttons["Add Widget"].firstMatch, 15).tap()
        let search = home.searchFields.firstMatch
        wait(search, 20).tap()
        search.typeText("OpenRev")
        wait(home.staticTexts["OpenRev"].firstMatch, 20)
        shot("home-search")
        home.collectionViews.cells.matching(NSPredicate(format: "label CONTAINS 'OpenRev'")).firstMatch.tap()
        let add = home.buttons.matching(NSPredicate(format: "label CONTAINS 'Add Widget'")).firstMatch
        wait(add, 20)
        // The preview is grey until the widget has started for the first time.
        Thread.sleep(forTimeInterval: 6)
        shot("home-choose")
        add.tap()
        let done = home.buttons["Done"].firstMatch
        if done.waitForExistence(timeout: 10) { done.tap() }
        let widget = home.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Revenue today'")).firstMatch
        wait(widget, 70)
        shot("home")
        // The website that was open in the app, not the first in the list.
        let name = home.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Lumen'")).firstMatch
        XCTAssertTrue(name.exists, "The widget shows another website")
    }
}
