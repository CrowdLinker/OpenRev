import XCTest

final class ReportsUITests: AppTestCase {
    /// The whole way: today, a sale's journey, reports, a source, filters, revenue, visitors, websites.
    private func tour(_ look: String, arguments: [String] = []) throws {
        try open(as: key("OWNER_TOKEN"), arguments: arguments)
        wait(element("headline"), 70)
        wait(app.staticTexts.matching(NSPredicate(format: "label CONTAINS '$'")).firstMatch, 70)
        Thread.sleep(forTimeInterval: 4)
        shot("\(look)-1-today")

        go(to: "reports")
        wait(element("chart"), 70)
        shot("\(look)-2-reports")
        app.swipeUp()
        shot("\(look)-3-reports-below")
        app.swipeUp()
        shot("\(look)-4-reports-end")

        go(to: "revenue")
        wait(element("revenue"), 70)
        Thread.sleep(forTimeInterval: 4)
        shot("\(look)-5-revenue")
        scroll(to: text(containing: "Subscribers"))
        shot("\(look)-6-revenue-below")

        go(to: "visitors")
        wait(element("map"), 70)
        shot("\(look)-7-visitors")
    }

    func testTourLight() throws {
        app.launchEnvironment["LOOK"] = "light"
        try tour("light")
    }

    func testTourDark() throws {
        app.launchEnvironment["LOOK"] = "dark"
        try tour("dark")
    }

    func testTourLargeText() throws {
        try tour("large", arguments: ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityL"])
    }

    func testDrillsDownAndFilters() throws {
        try open(as: key("OWNER_TOKEN"))
        go(to: "reports")
        wait(element("chart"), 70)

        // Touching the chart tells a bucket's figures.
        let chart = scroll(to: element("chart"))
        // On a small screen it begins behind the period's button.
        if chart.frame.midY > app.frame.height * 0.6 { app.swipeUp(velocity: .slow) }
        chart.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.5)).press(forDuration: 0.6, thenDragTo: chart.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)))

        for _ in 0..<4 where !element("metric-revenue").isHittable { app.swipeDown() }
        element("metric-revenue").tap()
        let all = element("all-channel")
        scroll(to: all).tap()
        let search = wait(app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Organic Search'")).firstMatch, 70)
        shot("breakdown")
        search.tap()
        wait(element("filters"), 70)
        wait(element("chart"), 70)
        shot("segment")
        back()
        back()

        // The period and filters of all reports.
        wait(element("period")).tap()
        shot("period")
        wait(app.buttons["Last 7 days"]).tap()
        wait(element("filter")).tap()
        scroll(to: app.buttons["Country"]).tap()
        // The report behind the sheet lists countries too.
        wait(app.navigationBars["Countries"])
        let country = app.collectionViews.buttons.matching(NSPredicate(format: "label CONTAINS 'United States'"))
        wait(country.firstMatch, 70)
        try XCTUnwrap(country.allElementsBoundByIndex.first { $0.isHittable }).tap()
        shot("filter-values")
        app.buttons["Use"].tap()
        wait(app.buttons["Filters: 1"], 15)
    }

    func testFollowsAPersonAndAFunnel() throws {
        try open(as: key("OWNER_TOKEN"))
        go(to: "revenue")
        wait(element("revenue"), 70)
        // The figures above it push the list down as they arrive.
        let payment = app.buttons.matching(NSPredicate(format: "label CONTAINS 'from '")).firstMatch
        scroll(to: element("all-payments"))
        wait(payment, 70)
        settled(scroll(to: element("all-payments"))).tap()
        wait(element("payments"), 70)
        // The first payment that says where it came from has a visitor.
        wait(app.buttons.matching(NSPredicate(format: "label CONTAINS 'from '")).firstMatch, 70)
        shot("payments")
        app.buttons.matching(NSPredicate(format: "label CONTAINS 'from '")).firstMatch.tap()
        wait(text(containing: "Paid"), 70)
        shot("visitor")

        go(to: "reports")
        let funnel = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Homepage to paid'")).firstMatch
        scroll(to: funnel).tap()
        wait(text(containing: "first step"), 70)
        shot("funnel")
    }

    func testSwitchesWebsites() throws {
        try open(as: key("OWNER_TOKEN"))
        wait(element("headline"), 70)
        if !isPad {
            wait(element("websites")).tap()
            wait(element("website-demo-fable"))
            Thread.sleep(forTimeInterval: 3)
            shot("websites")
        }
        wait(element("website-demo-fable")).tap()
        wait(app.staticTexts.matching(NSPredicate(format: "label CONTAINS '€'")).firstMatch, 70)
        shot("shop")
    }

    func testViewerSeesNoRevenue() throws {
        try open(as: key("VIEWER_TOKEN"))
        wait(text(containing: "Visitors today"), 70)
        go(to: "reports")
        wait(element("chart"), 70)
        XCTAssertFalse(element("metric-revenue").exists)
        XCTAssertFalse(isPad ? element("section-revenue").exists : app.tabBars.buttons["Revenue"].exists)
        XCTAssertEqual(app.staticTexts.matching(NSPredicate(format: "label CONTAINS '$'")).count, 0)
        shot("viewer")
    }

    func testEmptyAndEnormousWebsites() throws {
        try open(as: key("OWNER_TOKEN"), website: "test-empty")
        wait(text(containing: "No sales"), 70)
        shot("empty-today")
        go(to: "reports")
        wait(element("chart"), 70)
        shot("empty-reports")
        app.terminate()
        app.launchEnvironment = [:]
        try open(as: key("OWNER_TOKEN"), website: "test-huge")
        go(to: "reports")
        wait(element("chart"), 70)
        shot("huge-reports")
        go(to: "today")
        shot("huge-today")
    }

    func testSaysWhenSignedOut() throws {
        try open(as: "ort_" + String(repeating: "a", count: 48))
        wait(element("problem"), 70)
        shot("signed-out")
    }

    func testShowsSavedFiguresWhenTheServerIsGone() throws {
        try open(as: key("OWNER_TOKEN"))
        // The sidebar has figures too, sooner than the screen that has to be saved.
        wait(text(containing: "yesterday"), 70)
        Thread.sleep(forTimeInterval: 2)
        app.terminate()
        app.launchEnvironment = ["KEEP": "1", "BROKEN": "1"]
        app.launch()
        wait(element("status"), 70)
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS '$'")).firstMatch.exists)
        shot("offline")
    }

    func testSettings() throws {
        try open(as: key("OWNER_TOKEN"))
        wait(element("headline"), 70)
        if isPad { wait(element("more")).tap() } else { wait(element("websites")).tap() }
        wait(app.buttons["Settings"]).tap()
        wait(app.buttons["Disconnect"]).tap()
        shot("settings")
        let confirm = app.buttons.matching(NSPredicate(format: "label == 'Disconnect'"))
        XCTAssertGreaterThan(confirm.count, 1)
        confirm.allElementsBoundByIndex.first { $0.isHittable }?.tap()
        wait(element("connect"), 20)
    }
}
