import XCTest

/// Health, speed, tests, forms and what's behind the revenue.
final class InsightsUITests: AppTestCase {
    private func openDemo() throws {
        try open(environment: ["DEMO": "1", "DEMO_GOOD_DAY": "1"])
        wait(element("headline"), 70)
    }

    /// Against a real server, which has little of it: every screen opens, and says what it needs.
    func testScreensBehindMore() throws {
        try open(as: key("OWNER_TOKEN"))
        wait(element("headline"), 70)
        if !isPad {
            go(to: "more")
            wait(element("place-health"), 70)
            shot("more")
        }
        for place in ["health", "speed", "forms", "funnels"] {
            go(to: place)
            wait(element(place), 70)
            Thread.sleep(forTimeInterval: 3)
            XCTAssertFalse(text(containing: "Unexpected answer").exists)
            shot("place-\(place)")
        }
    }

    /// A decided test is on Today until somebody has looked at it.
    func testDecidedTest() throws {
        try openDemo()
        let card = scroll(to: element("attention"))
        XCTAssertTrue(card.label.contains("Yearly prices first"))
        shot("attention")
        settled(card).tap()
        XCTAssertEqual(wait(element("test-answer"), 30).label, "The new version won")
        shot("test-decided")
        scroll(to: text(containing: "New version against the original"))
        shot("test-difference")
        back()
        wait(element("headline"), 30)
        XCTAssertTrue(element("attention").waitForNonExistence(timeout: 20))
    }

    /// Both changes the app can make ask first.
    func testStopsATestAndTurnsAFlagOff() throws {
        try openDemo()
        go(to: "tests")
        settled(wait(element("test-shorter-signup"), 30)).tap()
        wait(element("test-answer"), 30)
        // Who's ahead isn't told while it runs.
        XCTAssertFalse(app.staticTexts["Winner"].exists)
        XCTAssertFalse(text(containing: "New version against the original").exists)
        shot("test-running")
        settled(scroll(to: element("change-test"))).tap()
        shot("test-question")
        wait(app.alerts.buttons["Cancel"]).tap()
        XCTAssertTrue(element("change-test").exists)
        settled(scroll(to: element("change-test"))).tap()
        wait(app.alerts.buttons["Stop it"]).tap()
        XCTAssertTrue(element("change-test").waitForNonExistence(timeout: 30))
        back()

        wait(app.buttons["Feature flags"]).tap()
        shot("flags")
        settled(scroll(to: element("test-new-editor"))).tap()
        settled(scroll(to: element("change-test"))).tap()
        wait(app.alerts.buttons["Turn off"]).tap()
        wait(text(containing: "nobody has it yet"), 30)
        shot("flag-off")
    }

    func testForms() throws {
        try openDemo()
        go(to: "forms")
        wait(element("forms"), 30)
        let form = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'form-'")).firstMatch
        settled(wait(form, 30)).tap()
        wait(text(containing: "People who answered"), 30)
        shot("form-results")
        app.buttons["Single answers"].tap()
        wait(element("form-answers"), 30)
        shot("form-answers")
    }

    func testBehindTheRevenue() throws {
        try openDemo()
        go(to: "revenue")
        wait(element("revenue"), 70)
        for (link, screen) in [("all-profit", "profit"), ("all-retention", "retention"), ("all-traced", "traced"), ("all-failed-payments", "failed-payments")] {
            settled(scroll(to: element(link))).tap()
            wait(element(screen), 30)
            Thread.sleep(forTimeInterval: 1)
            shot("money-\(screen)")
            back()
            wait(element("revenue"), 30)
        }
    }

    func testNotesAndHours() throws {
        try openDemo()
        go(to: "reports")
        wait(element("chart"), 70)
        settled(scroll(to: element("note"))).tap()
        wait(element("note-effect"), 30)
        shot("note-effect")
        back()
        wait(element("chart"), 30)
        scroll(to: text(containing: "When people come"))
        shot("hours")
    }

    func testHealthAndSpeed() throws {
        try openDemo()
        go(to: "health")
        wait(element("health-problem"), 30)
        shot("health")
        scroll(to: text(containing: "Last outages"))
        shot("uptime")
        go(to: "speed")
        wait(element("speed-chart"), 30)
        shot("speed")
        scroll(to: text(containing: "Do slow pages cost you conversions"))
        shot("speed-below")
        go(to: "crawlers")
        settled(scroll(to: element("all-ai-pages"))).tap()
        wait(element("ai-pages"), 30)
        shot("ai-pages")
    }
}
