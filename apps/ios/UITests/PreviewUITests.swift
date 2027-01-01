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
        XCTAssertTrue(text(containing: "Still waiting").waitForNonExistence(timeout: 60))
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

    /// Opens something and comes back, so that it's there at once when it's opened for the film. The demo makes up its
    /// figures as it goes, which takes this machine seconds, and a phone hardly any time.
    private func rehearse(_ element: XCUIElement, until shown: XCUIElement) {
        settled(element).tap()
        wait(shown, 90)
        Thread.sleep(forTimeInterval: 8)
        back()
        Thread.sleep(forTimeInterval: 2)
    }

    private func choose(period: String) {
        settled(wait(element("period"))).tap()
        settled(wait(button("label == %@", period))).tap()
        Thread.sleep(forTimeInterval: 12)
    }

    private func button(_ format: String, _ value: String) -> XCUIElement { app.buttons.matching(NSPredicate(format: format, value)).firstMatch }

    /// One of the player's choices. Each has a part that can't be seen, too.
    private func choice(_ label: String) -> XCUIElement {
        let all = app.webViews.descendants(matching: .any).matching(NSPredicate(format: "label == %@", label))
        wait(all.firstMatch)
        return all.allElementsBoundByIndex.first { $0.frame.width > 30 && $0.frame.height > 10 } ?? all.firstMatch
    }

    func testMoney() throws {
        // A renewal has no way to the payment to show. The demo makes up other sales every few minutes.
        let sale = app.buttons.matching(NSPredicate(format: "label CONTAINS 'from ' AND NOT label CONTAINS 'Renewal' AND NOT label CONTAINS 'from Direct'")).firstMatch
        for attempt in 0..<10 {
            if attempt > 0 { Thread.sleep(forTimeInterval: 45) }
            try begin()
            if sale.exists { break }
        }
        // Once the test that ended was looked at, Today begins with the money.
        if element("attention").waitForExistence(timeout: 10) {
            settled(element("attention")).tap()
            wait(element("test-answer"), 90)
            back()
            XCTAssertTrue(element("attention").waitForNonExistence(timeout: 20))
        }
        wait(sale)
        XCTAssertTrue(sale.isHittable)
        rehearse(sale, until: text(containing: "Paid"))
        wait(element("headline"))
        scene("today", 6)
        // The video's text is over the lowest part of a phone.
        if !isPad { scroll("to the sale", by: 0.25) }
        scene("sales", 2)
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
        choose(period: "Last 90 days")
        rehearse(scroll(to: element("all-profit")), until: element("profit"))
        for _ in 0..<2 where !isPad { app.swipeDown() }
        choose(period: "Last 30 days")
        scene("revenue", 5)
        drag("days", from: chart.coordinate(withNormalizedOffset: CGVector(dx: 0.12, dy: 0.5)), to: chart.coordinate(withNormalizedOffset: CGVector(dx: 0.72, dy: 0.5)),
            rests: 0.8, speed: 70, holds: 1)
        scene("revenue again", 2)
        tap("period", wait(element("period")))
        let quarter = wait(button("label == %@", "Last 90 days"))
        scene("menu", 1)
        tap("quarter", quarter)
        scene("90 days", 5)
        let profit = element("all-profit")
        if !profit.isHittable { scroll("to profit", by: 0.35) }
        scene("profit card", 2)
        tap("profit", profit)
        wait(element("profit"), 90)
        scene("channels", 7)
        go(to: "tests")
        let ended = button("label CONTAINS %@", "Yearly prices first")
        wait(ended, 90)
        rehearse(ended, until: element("test-answer"))
        scene("tests", 3)
        tap("test", ended)
        wait(element("test-answer"), 90)
        scene("winner", 4)
        if !isPad { scroll("to the new version", by: 0.2) }
        scene("new version", 7)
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
        wait(app.webViews.buttons["Play"], 150)
        back()
        go(to: "heatmaps")
        let views = app.webViews.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS[c] 'page views'")).firstMatch
        rehearse(wait(element("heatmap"), 90), until: views)
        scene("heatmaps", 2)
        tap("heatmap", element("heatmap"))
        wait(views, 90)
        scene("clicks", 5)
        tap("scrolling", choice("Scrolling"))
        scene("how far", 4)
        back()
        go(to: "forms")
        let form = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'form-'")).firstMatch
        rehearse(wait(form, 90), until: text(containing: "People who answered"))
        scene("forms", 2)
        tap("form", form)
        wait(text(containing: "People who answered"), 90)
        scene("answers", 8)
        try save(video: "stuck")
    }
}
