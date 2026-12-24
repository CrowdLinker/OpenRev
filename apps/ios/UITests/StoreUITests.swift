import XCTest

/// The App Store's pictures, from the demo: the same in every run, and with nobody's figures.
final class StoreUITests: AppTestCase {
    private func start(_ look: String) throws {
        app.launchEnvironment = [:]
        try open(environment: ["DEMO": "1", "LOOK": look, "DEMO_GOOD_DAY": "1"])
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
