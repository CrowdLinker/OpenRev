import XCTest

/// The App Store's pictures, from the demo: the same in every run, and with nobody's figures.
final class StoreUITests: AppTestCase {
    /// A time zone where it's between 7 and 8 in the evening now.
    private var evening: String {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .gmt
        var hours = 19 - calendar.component(.hour, from: .now)
        if hours > 12 { hours -= 24 }
        // These names count the other way round.
        return hours == 0 ? "Etc/GMT" : "Etc/GMT\(hours > 0 ? "-" : "+")\(abs(hours))"
    }

    private func start(_ look: String) throws {
        app.launchEnvironment = [:]
        try open(environment: ["DEMO": "1", "LOOK": look, "DEMO_TIME_ZONE": evening])
        wait(element("headline"), 70)
        wait(app.staticTexts.matching(NSPredicate(format: "label CONTAINS '$'")).firstMatch, 70)
        Thread.sleep(forTimeInterval: 5)
    }

    func testPictures() throws {
        try start("light")
        try XCTSkipIf(app.frame.height < 900, "The App Store takes them from the largest devices")
        shot("store-1-today")

        if !tracedSale.exists { app.buttons.matching(NSPredicate(format: "label == 'See all'")).firstMatch.tap() }
        settled(scroll(to: tracedSale)).tap()
        wait(text(containing: "Paid"), 70)
        Thread.sleep(forTimeInterval: 2)
        shot("store-2-journey")

        go(to: "reports")
        wait(element("chart"), 70)
        Thread.sleep(forTimeInterval: 4)
        shot("store-3-reports")

        go(to: "revenue")
        wait(element("revenue"), 70)
        Thread.sleep(forTimeInterval: 4)
        shot("store-4-revenue")

        go(to: "visitors")
        wait(element("map"), 70)
        Thread.sleep(forTimeInterval: 2)
        shot("store-5-visitors")

        app.terminate()
        try start("dark")
        shot("store-6-dark")
    }
}
