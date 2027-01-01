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

    private func skipOnSmallDevices() throws { try XCTSkipIf(app.frame.height < 900, "The App Store takes them from the largest devices") }

    private func settle() { Thread.sleep(forTimeInterval: 2.5) }

    func testPictures() throws {
        try start("light")
        try skipOnSmallDevices()
        // The test that Today tells about is a picture of its own. Once it's opened, Today is calm.
        if element("attention").waitForExistence(timeout: 10) {
            settled(element("attention")).tap()
            wait(element("test-answer"), 70)
            settle()
            shot("store-3-test")
            back()
            XCTAssertTrue(element("attention").waitForNonExistence(timeout: 20))
        }
        settle()
        shot("store-1-today")

        if !tracedSale.exists { app.buttons.matching(NSPredicate(format: "label == 'See all'")).firstMatch.tap() }
        settled(scroll(to: tracedSale)).tap()
        wait(text(containing: "Paid"), 70)
        settle()
        shot("store-2-journey")

        go(to: "revenue")
        wait(element("revenue"), 70)
        settle()
        shot("store-4-revenue")
        settled(scroll(to: element("all-profit"))).tap()
        wait(element("profit"), 70)
        settle()
        shot("store-5-profit")
    }

    func testMorePictures() throws {
        try start("light")
        try skipOnSmallDevices()
        go(to: "reports")
        wait(element("chart"), 70)
        settle()
        shot("store-6-reports")

        go(to: "visitors")
        wait(element("map"), 70)
        settle()
        shot("store-7-visitors")

        go(to: "health")
        wait(element("health-problem"), 70)
        settle()
        shot("store-8-health")

        go(to: "forms")
        settled(wait(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'form-'")).firstMatch, 70)).tap()
        wait(text(containing: "People who answered"), 70)
        settle()
        shot("store-9-forms")

        app.terminate()
        try start("dark")
        shot("store-10-dark")
    }
}
