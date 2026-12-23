import XCTest

final class ReportsUITests: AppTestCase {
    /// The whole way: today, a sale's journey, reports, a source, filters, revenue, visitors, websites.
    private func tour(_ look: String, arguments: [String] = []) throws {
        try open(as: key("OWNER_TOKEN"), arguments: arguments)
        wait(element("headline"), 40)
        wait(app.staticTexts.matching(NSPredicate(format: "label CONTAINS '$'")).firstMatch, 40)
        shot("\(look)-1-today")

        go(to: "reports")
        wait(element("chart"), 30)
        shot("\(look)-2-reports")
        app.swipeUp()
        shot("\(look)-3-reports-below")
        app.swipeUp()
        shot("\(look)-4-reports-end")

        go(to: "revenue")
        wait(element("revenue"), 30)
        wait(text(containing: "Subscribers"), 30)
        shot("\(look)-5-revenue")
        app.swipeUp()
        shot("\(look)-6-revenue-below")

        go(to: "visitors")
        wait(element("map"), 30)
        shot("\(look)-7-visitors")
    }

    func testTourLight() throws {
        XCUIDevice.shared.appearance = .light
        try tour("light")
    }

    func testTourDark() throws {
        XCUIDevice.shared.appearance = .dark
        defer { XCUIDevice.shared.appearance = .light }
        try tour("dark")
    }

    func testTourLargeText() throws {
        try tour("large", arguments: ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityL"])
    }

    func testDrillsDownAndFilters() throws {
        try open(as: key("OWNER_TOKEN"))
        go(to: "reports")
        wait(element("chart"), 30)

        // Touching the chart tells a bucket's figures.
        let chart = element("chart")
        chart.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.5)).press(forDuration: 0.6, thenDragTo: chart.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)))

        element("metric-revenue").tap()
        let all = element("all-channel")
        for _ in 0..<4 where !all.isHittable { app.swipeUp(velocity: .slow) }
        all.tap()
        let search = wait(app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Organic Search'")).firstMatch, 30)
        shot("breakdown")
        search.tap()
        wait(element("filters"), 30)
        wait(element("chart"), 30)
        shot("segment")
        back()
        back()

        // The period and filters of all reports.
        wait(element("period")).tap()
        shot("period")
        wait(app.buttons["Last 7 days"]).tap()
        wait(element("filter")).tap()
        wait(app.buttons["Country"]).tap()
        wait(app.buttons.matching(NSPredicate(format: "label CONTAINS 'United States'")).firstMatch, 30).tap()
        shot("filter-values")
        app.buttons["Use"].tap()
        wait(app.buttons["Filters: 1"], 15)
    }

    func testFollowsAPersonAndAFunnel() throws {
        try open(as: key("OWNER_TOKEN"))
        go(to: "revenue")
        let all = wait(element("all-payments"), 40)
        for _ in 0..<6 where !all.isHittable { app.swipeUp(velocity: .slow) }
        all.tap()
        wait(element("payments"), 30)
        // The first payment that says where it came from has a visitor.
        wait(app.buttons.matching(NSPredicate(format: "label CONTAINS 'from '")).firstMatch, 30)
        shot("payments")
        app.buttons.matching(NSPredicate(format: "label CONTAINS 'from '")).firstMatch.tap()
        wait(text(containing: "Paid"), 30)
        shot("visitor")

        go(to: "reports")
        let funnel = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Homepage to paid'")).firstMatch
        for _ in 0..<10 where !(funnel.exists && funnel.isHittable) { app.swipeUp() }
        funnel.tap()
        wait(text(containing: "first step"), 30)
        shot("funnel")
    }

    func testSwitchesWebsites() throws {
        try open(as: key("OWNER_TOKEN"))
        wait(element("headline"), 40)
        if !isPad {
            wait(element("websites")).tap()
            wait(element("website-demo-fable"))
            Thread.sleep(forTimeInterval: 3)
            shot("websites")
        }
        wait(element("website-demo-fable")).tap()
        wait(app.staticTexts.matching(NSPredicate(format: "label CONTAINS '€'")).firstMatch, 30)
        shot("shop")
    }

    func testViewerSeesNoRevenue() throws {
        try open(as: key("VIEWER_TOKEN"))
        wait(text(containing: "Visitors today"), 40)
        go(to: "reports")
        wait(element("chart"), 30)
        XCTAssertFalse(element("metric-revenue").exists)
        XCTAssertFalse(isPad ? element("section-revenue").exists : app.tabBars.buttons["Revenue"].exists)
        XCTAssertEqual(app.staticTexts.matching(NSPredicate(format: "label CONTAINS '$'")).count, 0)
        shot("viewer")
    }

    func testEmptyAndEnormousWebsites() throws {
        try open(as: key("OWNER_TOKEN"), website: "test-empty")
        wait(text(containing: "No sales"), 40)
        shot("empty-today")
        go(to: "reports")
        wait(element("chart"), 30)
        shot("empty-reports")
        app.terminate()
        app.launchEnvironment = [:]
        try open(as: key("OWNER_TOKEN"), website: "test-huge")
        go(to: "reports")
        wait(element("chart"), 30)
        shot("huge-reports")
        go(to: "today")
        shot("huge-today")
    }

    func testSaysWhenSignedOut() throws {
        try open(as: "ort_" + String(repeating: "a", count: 48))
        wait(element("problem"), 40)
        shot("signed-out")
    }

    func testShowsSavedFiguresWhenTheServerIsGone() throws {
        try open(as: key("OWNER_TOKEN"))
        wait(app.staticTexts.matching(NSPredicate(format: "label CONTAINS '$'")).firstMatch, 40)
        app.terminate()
        app.launchEnvironment = ["KEEP": "1", "BROKEN": "1"]
        app.launch()
        wait(element("status"), 30)
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS '$'")).firstMatch.exists)
        shot("offline")
    }

    func testSettings() throws {
        try open(as: key("OWNER_TOKEN"))
        wait(element("headline"), 40)
        if isPad { wait(element("more")).tap() } else { wait(element("websites")).tap() }
        wait(app.buttons["Settings"]).tap()
        wait(app.buttons["Disconnect"]).tap()
        shot("settings")
        app.buttons.matching(identifier: "Disconnect").allElementsBoundByIndex.last?.tap()
        wait(element("connect"), 20)
    }
}
