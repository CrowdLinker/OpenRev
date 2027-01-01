import XCTest

/// Walks through the demo for the App Store's three videos, at a pace people can follow. The workflow "iOS videos" films the
/// screen meanwhile, and scripts/store-previews.mjs cuts what it filmed: marks.json says when something began, and where a
/// finger was.
final class PreviewUITests: AppTestCase {
    private struct Mark: Encodable {
        /// Seconds since 1970.
        let at: Double
        let name: String
        /// From 0 to 1, from the top left of the screen as it's held.
        var x: Double?
        var y: Double?
        var toX: Double?
        var toY: Double?
        /// How long the finger rests before it moves, and how long it then moves.
        var rests: Double?
        var moves: Double?
    }

    private var marks: [Mark] = []

    private func begin() throws {
        try XCTSkipIf(Self.environment["PREVIEWS"] == nil, "Only the workflow that films needs this")
        // The same as in the store's pictures: see StoreUITests.
        try open(arguments: isPad ? ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryXL"] : [], environment: ["DEMO": "1", "LOOK": "light", "DEMO_GOOD_DAY": "1"])
        wait(element("headline"), 90)
        wait(app.staticTexts.matching(NSPredicate(format: "label CONTAINS '$'")).firstMatch, 90)
        Thread.sleep(forTimeInterval: 5)
    }

    private func save(video: String) throws {
        let folder = try XCTUnwrap(Self.environment["PREVIEWS"])
        try JSONEncoder().encode(marks).write(to: URL(fileURLWithPath: "\(folder)/\(video).json"))
    }

    /// Nothing moves from here on, for so long that it can be read.
    private func scene(_ name: String, _ seconds: TimeInterval) {
        Thread.sleep(forTimeInterval: 1.5)
        marks.append(Mark(at: Date().timeIntervalSince1970, name: name))
        Thread.sleep(forTimeInterval: seconds)
    }

    private func place(_ point: XCUICoordinate) -> (x: Double, y: Double) {
        let screen = app.frame
        return (Double((point.screenPoint.x - screen.minX) / screen.width), Double((point.screenPoint.y - screen.minY) / screen.height))
    }

    private func tap(_ name: String, _ element: XCUIElement, at offset: CGVector = CGVector(dx: 0.5, dy: 0.5)) {
        let point = settled(element).coordinate(withNormalizedOffset: offset)
        let (x, y) = place(point)
        marks.append(Mark(at: Date().timeIntervalSince1970, name: name, x: x, y: y))
        point.tap()
    }

    private func drag(_ name: String, from: XCUICoordinate, to: XCUICoordinate, rests: TimeInterval = 0.05, speed: CGFloat, holds: TimeInterval = 0.4) {
        let (x, y) = place(from), (toX, toY) = place(to)
        let moves = Double(hypot(to.screenPoint.x - from.screenPoint.x, to.screenPoint.y - from.screenPoint.y) / speed)
        marks.append(Mark(at: Date().timeIntervalSince1970, name: name, x: x, y: y, toX: toX, toY: toY, rests: rests, moves: moves))
        from.press(forDuration: rests, thenDragTo: to, withVelocity: XCUIGestureVelocity(rawValue: speed), thenHoldForDuration: holds)
    }

    /// Moves the page up by a part of the screen's height, without a swing at the end.
    private func scroll(_ name: String, by share: Double, x: Double = 0.5) {
        let whole = app.coordinate(withNormalizedOffset: .zero)
        let size = app.frame.size
        drag(name, from: whole.withOffset(CGVector(dx: size.width * x, dy: size.height * (0.45 + share / 2))),
            to: whole.withOffset(CGVector(dx: size.width * x, dy: size.height * (0.45 - share / 2))), speed: 260)
    }

    private func button(_ format: String, _ value: String) -> XCUIElement { app.buttons.matching(NSPredicate(format: format, value)).firstMatch }

    func testMoney() throws {
        try begin()
        // Once the test that ended was looked at, Today begins with the money.
        if element("attention").waitForExistence(timeout: 10) {
            settled(element("attention")).tap()
            wait(element("test-answer"), 90)
            back()
            XCTAssertTrue(element("attention").waitForNonExistence(timeout: 20))
        }
        let sale = app.buttons.matching(NSPredicate(format: "label CONTAINS 'from ' AND NOT label CONTAINS 'Renewal' AND NOT label CONTAINS 'from Direct'")).firstMatch
        wait(sale)
        XCTAssertTrue(sale.isHittable)
        scene("today", 6)
        tap("sale", sale)
        wait(text(containing: "Paid"), 90)
        scene("journey", 5)
        if !isPad {
            scroll("read on", by: 0.25)
            scene("first visit", 3)
        }
        back()
        wait(element("headline"))
        scene("today again", 2)
        if !isPad {
            scroll("to the sources", by: 0.55)
            scroll("further", by: 0.35)
        }
        XCTAssertTrue(text(containing: "Where people come from").exists)
        scene("sources", 7)
        try save(video: "money")
    }

    func testEarns() throws {
        try begin()
        go(to: "revenue")
        wait(element("revenue"), 90)
        let chart = wait(app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Revenue over time'")).firstMatch, 90)
        scene("revenue", 5)
        drag("days", from: chart.coordinate(withNormalizedOffset: CGVector(dx: 0.12, dy: 0.5)), to: chart.coordinate(withNormalizedOffset: CGVector(dx: 0.72, dy: 0.5)),
            rests: 0.8, speed: 70, holds: 1)
        scene("revenue again", 2)
        tap("period", wait(element("period")))
        let quarter = wait(button("label == %@", "Last 90 days"))
        scene("menu", 1)
        tap("quarter", quarter)
        scene("90 days", 1)
        // The demo makes up these days now.
        Thread.sleep(forTimeInterval: 12)
        scene("90 days drawn", 4)
        let profit = element("all-profit")
        if !profit.isHittable { scroll("to profit", by: 0.35) }
        scene("profit card", 2)
        tap("profit", profit)
        wait(element("profit"), 90)
        Thread.sleep(forTimeInterval: 6)
        scene("channels", 6)
        go(to: "tests")
        let ended = button("label CONTAINS %@", "Yearly prices first")
        wait(ended, 90)
        scene("tests", 3)
        tap("test", ended)
        wait(element("test-answer"), 90)
        scene("winner", 8)
        try save(video: "earns")
    }

    func testStuck() throws {
        try begin()
        go(to: "recordings")
        wait(element("recording"), 90)
        scene("recordings", 3)
        tap("recording", button("label CONTAINS %@", "Rage clicks"))
        wait(app.webViews.buttons["Pause"], 90)
        marks.append(Mark(at: Date().timeIntervalSince1970, name: "plays"))
        // To its end, and then once more from just before the visitor gets stuck.
        let play = wait(app.webViews.buttons["Play"], 150)
        for _ in 0..<2 { app.webViews.buttons["Back 10 seconds"].tap() }
        scene("before the error", 1)
        tap("play", play)
        wait(app.webViews.buttons["Pause"], 20)
        wait(app.webViews.buttons["Play"], 60)
        scene("the end", 2)
        back()
        go(to: "heatmaps")
        wait(element("heatmap"), 90)
        scene("heatmaps", 2)
        tap("heatmap", element("heatmap"))
        wait(app.webViews.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS[c] 'page views'")).firstMatch, 90)
        scene("clicks", 5)
        tap("scrolling", wait(app.webViews.buttons["Scrolling"]))
        scene("how far", 4)
        back()
        go(to: "forms")
        let form = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'form-'")).firstMatch
        wait(form, 90)
        scene("forms", 2)
        tap("form", form)
        wait(text(containing: "People who answered"), 90)
        scene("answers", 8)
        try save(video: "stuck")
    }
}
