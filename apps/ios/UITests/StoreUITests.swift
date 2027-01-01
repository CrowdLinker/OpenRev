import XCTest

/// The App Store's pictures, from the demo: the same in every run, and with nobody's figures.
final class StoreUITests: AppTestCase {
    private func start(_ look: String) throws {
        app.launchEnvironment = [:]
        // The iPad has room to spare: larger text fills it, and can be read in the store's small pictures.
        try open(arguments: isPad ? ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryXL"] : [], environment: ["DEMO": "1", "LOOK": look, "DEMO_GOOD_DAY": "1"])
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
        // The iPad has room for both.
        if element("attention").waitForExistence(timeout: 10) {
            if isPad { settle(); shot("store-1-today") }
            settled(element("attention")).tap()
            wait(element("test-answer"), 70)
            settle()
            shot("store-3-test")
            back()
            XCTAssertTrue(element("attention").waitForNonExistence(timeout: 20))
        }
        if !isPad {
            settle()
            shot("store-1-today")
        }

        // Somebody's first payment, with the visits before it on the screen. A renewal has others above them.
        let sale = app.buttons.matching(NSPredicate(format: "label CONTAINS 'from ' AND NOT label CONTAINS 'Renewal' AND NOT label CONTAINS 'from Direct'")).firstMatch
        if !sale.exists { app.buttons.matching(NSPredicate(format: "label == 'See all'")).firstMatch.tap() }
        settled(scroll(to: sale)).tap()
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

    /// A visit with trouble, and where the page is clicked.
    func testWatchingPictures() throws {
        try start("light")
        try skipOnSmallDevices()
        go(to: "recordings")
        wait(element("recording"), 70)
        settled(app.buttons.matching(NSPredicate(format: "label CONTAINS 'Rage clicks'")).firstMatch).tap()
        wait(app.webViews.buttons["Pause"], 70)
        // Ten seconds before its end is where the visitor is stuck, however slow this machine is.
        wait(app.webViews.buttons["Play"], 120)
        app.webViews.buttons["Back 10 seconds"].tap()
        settle()
        shot("store-6-recording")
        back()
        go(to: "heatmaps")
        settled(wait(element("heatmap"), 70)).tap()
        wait(app.webViews.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS[c] 'page views'")).firstMatch, 70)
        settle()
        shot("store-6-heatmap")
        if isPad {
            wait(element("heatmap-device")).tap()
            wait(app.buttons.matching(NSPredicate(format: "label CONTAINS 'Computers'")).firstMatch).tap()
            wait(app.webViews.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS[c] 'page views'")).firstMatch, 70)
            settle()
            shot("store-6-heatmap-wide")
        }
    }

    func testMorePictures() throws {
        try start("light")
        try skipOnSmallDevices()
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
