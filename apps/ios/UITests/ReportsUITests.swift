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
        choose(metric: "revenue")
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

        // The server can't filter what customers are worth, so with a filter on it isn't there.
        go(to: "revenue")
        scroll(to: element("all-payments"))
        for _ in 0..<3 { app.swipeUp() }
        XCTAssertFalse(app.staticTexts["Customer value"].exists)
    }

    func testFollowsAPersonAndAFunnel() throws {
        try open(as: key("OWNER_TOKEN"))
        go(to: "revenue")
        wait(element("revenue"), 70)
        // The figures above it push the list down as they arrive.
        let payment = app.buttons.matching(NSPredicate(format: "label CONTAINS 'from ' OR label CONTAINS 'Renewal' OR label CONTAINS 'Refund'")).firstMatch
        scroll(to: element("all-payments"))
        wait(payment, 70)
        settled(scroll(to: element("all-payments"))).tap()
        wait(element("payments"), 70)
        wait(payment, 70)
        shot("payments")
        settled(scroll(to: tracedSale)).tap()
        wait(text(containing: "Paid"), 70)
        shot("visitor")

        go(to: "reports")
        let funnel = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Homepage to paid'")).firstMatch
        scroll(to: funnel).tap()
        wait(text(containing: "first step"), 70)
        shot("funnel")
    }

    /// The list says which days it's about: those chosen in Revenue, and 30 days from Today, where there's nothing to choose.
    func testPaymentsSayTheirPeriod() throws {
        try open(as: key("OWNER_TOKEN"))
        let seeAll = app.buttons.matching(NSPredicate(format: "label == 'See all'")).firstMatch
        wait(text(containing: "Latest sales"), 70)
        settled(scroll(to: seeAll)).tap()
        XCTAssertEqual(wait(element("payments-period"), 70).label, "Last 30 days")
        XCTAssertFalse(element("period").exists)
        shot("payments-from-today")

        go(to: "revenue")
        wait(element("period"), 70).tap()
        wait(app.buttons["Yesterday"]).tap()
        settled(scroll(to: element("all-payments"))).tap()
        XCTAssertEqual(wait(element("payments-period"), 70).label, "Yesterday")
        XCTAssertTrue(wait(element("period")).label.contains("Yesterday"))
        shot("payments-yesterday")
    }

    /// VoiceOver reads a chart's days with their amounts, and the row's own figure when rows are ordered by it.
    func testSpeaksFigures() throws {
        try open(as: key("OWNER_TOKEN"))
        go(to: "reports")
        wait(element("metric-revenue"), 70)
        choose(metric: "revenue")
        wait(element("chart"), 70)
        let day = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS ', 20' AND value BEGINSWITH '$'")).firstMatch
        if !day.waitForExistence(timeout: 20) {
            add(XCTAttachment(string: element("chart").debugDescription))
            XCTFail("No day of the chart can be read: \(element("chart").debugDescription.prefix(3000))")
        }
        scroll(to: element("all-channel")).tap()
        wait(element("order"), 70).tap()
        if !app.buttons["Best conversion"].waitForExistence(timeout: 3) { app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Order'")).firstMatch.tap() }
        wait(app.buttons["Best conversion"]).tap()
        wait(app.buttons.matching(NSPredicate(format: "value CONTAINS '% conversion'")).firstMatch, 70)
        shot("breakdown-conversion")
    }

    /// OpenRev can keep only daily totals of older days. Figures that cover less, or are an estimate, say so.
    func testSaysWhatFiguresCover() throws {
        try open(as: key("OWNER_TOKEN"), environment: ["TOTALS": "1"])
        go(to: "reports")
        wait(element("chart"), 70)
        wait(text(containing: "Visitors are an estimate"), 70)
        shot("estimated")
        go(to: "visitors")
        wait(element("map"), 70)
        scroll(to: text(containing: "Only visits from"))
        shot("limited")
    }

    /// The server may answer in larger steps than asked for. The chart's labels and the menu say which.
    func testFollowsTheServersSteps() throws {
        try open(as: key("OWNER_TOKEN"), environment: ["WEEKS": "1"])
        go(to: "reports")
        wait(element("chart"), 70)
        // A week says its first and last day.
        let week = app.descendants(matching: .any).matching(NSPredicate(format: "label MATCHES %@ AND value != ''", ".*[0-9].*\u{2013}.*20[0-9][0-9].*")).firstMatch
        if !week.waitForExistence(timeout: 20) { XCTFail("No week in the chart: \(element("chart").debugDescription.prefix(3000))") }
        wait(element("period")).tap()
        wait(app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Detail'")).firstMatch).tap()
        let steps = wait(app.buttons["By week"])
        shot("period-weeks")
        XCTAssertTrue(steps.isSelected, steps.debugDescription)
        XCTAssertFalse(app.buttons["By day"].isSelected)
    }

    /// The server takes ten filters: with ten on, rows lead nowhere and there's nothing to add, until one goes.
    func testStopsAtTenFilters() throws {
        try open(as: key("OWNER_TOKEN"), environment: ["FILTERS": "1"])
        go(to: "reports")
        wait(app.buttons["Filters: 10"], 70)
        let row = app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Organic Search'")).firstMatch
        let link = app.buttons.matching(NSPredicate(format: "label == 'Organic Search'")).firstMatch
        scroll(to: element("all-channel"))
        wait(row, 70)
        XCTAssertFalse(link.exists, "This row would add an eleventh filter")
        element("filter").tap()
        wait(app.navigationBars["Filters"])
        shot("filters-ten")
        for _ in 0..<3 { app.collectionViews.firstMatch.swipeUp() }
        XCTAssertFalse(app.buttons["Channel"].exists)
        app.buttons["Remove"].firstMatch.tap()
        scroll(to: app.buttons["Channel"])
        app.navigationBars["Filters"].buttons["Done"].tap()
        wait(app.buttons["Filters: 9"])
        wait(link, 70)
    }

    /// Twenty values are the most one filter can have. The others can't be chosen then, but any can be given back.
    func testStopsAtTwentyValues() throws {
        try open(as: key("OWNER_TOKEN"))
        go(to: "reports")
        wait(element("chart"), 70)
        element("filter").tap()
        scroll(to: app.buttons["City"]).tap()
        wait(app.navigationBars["Cities"])
        let values = app.buttons.matching(NSPredicate(format: "identifier == 'value'"))
        wait(values.firstMatch, 70)
        // The sheet is half a screen at first.
        app.navigationBars["Cities"].coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.3)).press(forDuration: 0.1, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.02)))
        let list = app.collectionViews.containing(NSPredicate(format: "identifier == 'value'")).firstMatch
        // Only what no bar covers. On iPhones the search field lies over the end of the list: a tap on it opens the keyboard,
        // and then nothing scrolls.
        let search = app.searchFields.firstMatch
        let top = app.navigationBars["Cities"].frame.maxY
        let end = search.exists && search.frame.minY > app.frame.midY ? search.frame.minY - 12 : list.frame.maxY
        /// The rows in between, all from one look at the screen: asking for each one takes minutes on a slow machine.
        func rows() throws -> [any XCUIElementSnapshot] {
            func all(_ part: any XCUIElementSnapshot) -> [any XCUIElementSnapshot] { part.identifier == "value" ? [part] : part.children.flatMap(all) }
            return try all(list.snapshot()).filter { $0.frame.minY > top && $0.frame.maxY < end }
        }
        var chosen: Set<String> = []
        for _ in 0..<16 where chosen.count < 20 {
            let shown = try rows()
            chosen.formUnion(shown.filter(\.isSelected).map(\.label))
            let next = shown.filter { !$0.isSelected }.prefix(20 - chosen.count)
            for row in next {
                app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: row.frame.midX, dy: row.frame.midY)).tap()
            }
            // The next look says whether the taps arrived. Less than a screen, without a swing: there are hardly more than
            // twenty, so none may be skipped.
            if next.isEmpty, chosen.count < 20 {
                let from = list.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.65)), to = list.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.25))
                from.press(forDuration: 0.05, thenDragTo: to, withVelocity: .slow, thenHoldForDuration: 0.2)
            }
        }
        XCTAssertEqual(chosen.count, 20)
        let off = values.matching(NSPredicate(format: "selected == false")).firstMatch
        for _ in 0..<4 where !off.exists { list.swipeUp(velocity: .slow) }
        XCTAssertFalse(wait(off).isEnabled, "This would be the 21st")
        shot("filter-twenty")
        // One in the middle, where no bar lies over it.
        let middle = app.frame.height * 0.3...app.frame.height * 0.75
        func selected() -> XCUIElement? { values.allElementsBoundByIndex.first { $0.isSelected && middle.contains($0.frame.midY) } }
        for _ in 0..<4 where selected() == nil { list.swipeDown(velocity: .slow) }
        let on = try XCTUnwrap(selected()), label = on.label
        XCTAssertTrue(on.isEnabled)
        on.tap()
        let givenBack = values.matching(NSPredicate(format: "label == %@ AND selected == false", label)).firstMatch
        XCTAssertTrue(wait(givenBack).isEnabled)
        app.navigationBars["Cities"].buttons["Use"].tap()
        wait(app.buttons["Filters: 1"], 15)
        // The server takes them.
        wait(element("chart"), 70)
        XCTAssertFalse(element("problem").exists)
    }

    /// Searches, posts and crawlers are at the end of the reports, and gone while filtering, which they can't be.
    func testHowTheWebsiteIsFound() throws {
        try open(as: key("OWNER_TOKEN"))
        go(to: "reports")
        wait(element("chart"), 70)
        wait(text(containing: "Launched on Product Hunt"), 70)
        shot("notes")
        for _ in 0..<12 where !element("all-keywords").exists { app.swipeUp() }
        settled(scroll(to: element("all-keywords")))
        shot("discovery")
        element("all-keywords").tap()
        wait(text(containing: "stripe analytics dashboard"), 70)
        XCTAssertFalse(element("filter").exists)
        shot("keywords")
        back()
        XCTAssertTrue(app.navigationBars["Google searches"].waitForNonExistence(timeout: 10))

        settled(scroll(to: element("all-social"))).tap()
        wait(text(containing: "which of my blog posts"), 70)
        shot("social")
        app.buttons["Hacker News"].firstMatch.tap()
        XCTAssertTrue(text(containing: "which of my blog posts").waitForNonExistence(timeout: 10))
        back()
        // Not to the searches, which were left before.
        wait(element("reports"))
        XCTAssertFalse(app.navigationBars["Google searches"].exists)

        settled(scroll(to: element("all-crawlers"))).tap()
        wait(element("crawler-chart"), 70)
        wait(text(containing: "GPTBot"), 70)
        shot("crawlers")
        settled(scroll(to: element("kind-search"))).tap()
        XCTAssertTrue(text(containing: "GPTBot").waitForNonExistence(timeout: 70))
        shot("crawlers-search")
    }

    /// The goal its owner follows is among the figures, and a goal's own reports begin with what it brought.
    func testGoals() throws {
        try open(as: key("OWNER_TOKEN"))
        go(to: "reports")
        wait(element("chart"), 70)
        choose(metric: "goal")
        shot("goal-chart")
        let all = scroll(to: element("all-goal"))
        settled(all).tap()
        let goal = app.buttons.matching(NSPredicate(format: "label == 'signup'")).firstMatch
        settled(wait(goal, 70)).tap()
        wait(text(containing: "placement"), 70)
        shot("goal")
        for _ in 0..<12 { app.swipeUp() }
        XCTAssertFalse(element("all-keywords").exists)
    }

    /// A piece of a value filters too, and what it matches shows before it's used.
    func testFiltersByAPiece() throws {
        try open(as: key("OWNER_TOKEN"))
        go(to: "reports")
        wait(element("chart"), 70)
        element("filter").tap()
        scroll(to: app.buttons["Page"]).tap()
        wait(app.navigationBars["Pages"])
        wait(app.buttons.matching(NSPredicate(format: "identifier == 'value'")).firstMatch, 70)
        element("match").tap()
        wait(app.buttons["contains"]).tap()
        let part = wait(element("part"))
        XCTAssertFalse(app.navigationBars["Pages"].buttons["Use"].isEnabled)
        part.tap()
        part.typeText("/blog")
        wait(text(containing: "/blog/stripe-analytics"))
        shot("filter-part")
        app.navigationBars["Pages"].buttons["Use"].tap()
        wait(app.buttons["Filters: 1"], 15)
        wait(element("chart"), 70)
        XCTAssertFalse(element("problem").exists)
    }

    func testCountriesAndRecurringRevenue() throws {
        try open(as: key("OWNER_TOKEN"))
        go(to: "reports")
        wait(element("chart"), 70)
        settled(scroll(to: element("all-country"))).tap()
        wait(app.buttons.matching(NSPredicate(format: "label CONTAINS 'United States'")).firstMatch, 70)
        shot("countries")
        go(to: "revenue")
        wait(element("revenue"), 70)
        scroll(to: text(containing: "Recurring revenue by"))
        wait(text(containing: "subscribers"), 70)
        shot("recurring-by")
        go(to: "visitors")
        wait(element("map"), 70)
        // The heading stays where it is; the rows below it change every few seconds.
        settled(scroll(to: text(containing: "Last 30 minutes")))
        wait(element("activity"))
        shot("activity")
    }

    /// One report the server gives up on takes nothing else with it.
    func testOneReportFails() throws {
        try open(as: key("OWNER_TOKEN"), environment: ["BUSY": "1"])
        go(to: "revenue")
        wait(element("revenue"), 70)
        let retry = app.buttons["Try again"].firstMatch
        settled(scroll(to: retry))
        XCTAssertTrue(text(containing: "The server is busy").exists)
        XCTAssertFalse(element("problem").exists)
        shot("one-report-fails")
        retry.tap()
        wait(retry, 30)
        app.buttons["Sources"].firstMatch.tap()
        XCTAssertTrue(retry.waitForNonExistence(timeout: 70))
        scroll(to: element("all-payments"))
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
