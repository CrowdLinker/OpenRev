import XCTest

/// Recordings and heatmaps, with the demo's: everything they show is in the app.
final class WatchingUITests: AppTestCase {
    private func openDemo() throws { try open(environment: ["DEMO": "1"]) }
    /// What the player's own page shows.
    private func page(_ text: String) -> XCUIElement { app.webViews.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS[c] %@", text)).firstMatch }

    func testRecordings() throws {
        try openDemo()
        go(to: "recordings")
        let first = wait(element("recording"), 30)
        shot("recordings")
        settled(first).tap()
        wait(app.webViews.firstMatch, 30)
        let toggle = wait(app.webViews.buttons.matching(NSPredicate(format: "label == 'Pause' OR label == 'Play'")).firstMatch, 40)
        Thread.sleep(forTimeInterval: 6)
        shot("recording")
        drewPage()
        if toggle.label == "Pause" { toggle.tap() }
        wait(app.webViews.buttons["Play"], 10)
        // Leaving the app and coming back leaves it where it was.
        XCUIDevice.shared.press(.home)
        Thread.sleep(forTimeInterval: 2)
        app.activate()
        wait(app.webViews.buttons["Play"], 20)
        drewPage()
        wait(element("recording-visitor")).tap()
        wait(element("visitor"), 30)
        // And from the visitor back to the recording.
        settled(scroll(to: element("recording")))
        shot("visitor-recordings")
    }

    /// On its side a phone is low: all of the player's buttons still fit below the app's bar.
    func testPhoneOnItsSide() throws {
        try XCTSkipIf(isPad, "An iPad is high enough on its side")
        try openDemo()
        for (place, row, last) in [("recordings", "recording", "What happened"), ("heatmaps", "heatmap", "Most clicks")] {
            go(to: place)
            settled(wait(element(row), 30)).tap()
            wait(app.webViews.firstMatch, 30)
            let button = app.webViews.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", last)).firstMatch
            wait(button, 40)
            XCUIDevice.shared.orientation = .landscapeLeft
            // The screen can be made anew for the other shape.
            Thread.sleep(forTimeInterval: 4)
            wait(button, 40)
            shot("\(row)-on-its-side")
            XCTAssertGreaterThan(app.frame.width, app.frame.height)
            XCTAssertTrue(app.frame.contains(settled(button).frame), "\(button.frame) is outside \(app.frame)")
            XCTAssertTrue(button.isHittable)
            XCUIDevice.shared.orientation = .portrait
            Thread.sleep(forTimeInterval: 4)
            wait(button, 40)
            // The tabs are hidden here.
            back()
        }
    }

    func testOtherDevices() throws {
        try openDemo()
        go(to: "recordings")
        wait(element("recording"), 30)
        app.segmentedControls.firstMatch.buttons["Computers"].tap()
        wait(text(containing: "No recordings from computers"), 20)
        shot("recordings-none")
        settled(wait(element("device-mobile"))).tap()
        wait(element("recording"), 20)
    }

    func testHeatmaps() throws {
        try openDemo()
        go(to: "heatmaps")
        settled(wait(element("heatmap"), 30)).tap()
        wait(app.webViews.firstMatch, 30)
        wait(page("page views"), 40)
        Thread.sleep(forTimeInterval: 2)
        shot("heatmap")
        drewPage()
        wait(element("heatmap-device")).tap()
        shot("heatmap-devices")
        wait(app.buttons.matching(NSPredicate(format: "label CONTAINS 'Tablets'")).firstMatch).tap()
        wait(text(containing: "Nobody looked at it on a tablet"), 30)
        settled(wait(element("device-desktop"))).tap()
        wait(page("page views"), 40)
        Thread.sleep(forTimeInterval: 2)
        shot("heatmap-desktop")
        drewPage()
        // Down to its end, and nothing of it stays white.
        for _ in 0..<8 {
            app.webViews.firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).press(forDuration: 0.05, thenDragTo: app.webViews.firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.2)))
        }
        shot("heatmap-desktop-end")
        drewPage()
    }
}

/// Sections that a server brings along.
final class SectionUITests: AppTestCase {
    private func openSection() throws {
        try open(as: key("OWNER_TOKEN"), environment: ["SECTIONS": "1"])
        XCTAssertTrue(wait(element("attention"), 60).label.contains("Water the tomatoes"))
        shot("section-today")
        if isPad {
            settled(wait(app.collectionViews.cells.containing(.any, identifier: "section-server-garden").firstMatch)).coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        } else {
            wait(app.tabBars.buttons["More"]).tap()
            settled(wait(element("place-server-garden"))).tap()
        }
        wait(text(containing: "This summer"), 30)
    }

    func testSection() throws {
        try openSection()
        shot("section")
        XCTAssertFalse(text(containing: "Not shown").exists)
        XCTAssertFalse(app.buttons["Can't be shown"].exists)
        scroll(to: text(containing: "are only text"))
        XCTAssertFalse(app.links.firstMatch.exists)
        scroll(to: app.descendants(matching: .any).matching(NSPredicate(format: "label == 'The plan of the garden'")).firstMatch)
        shot("section-below")
        settled(scroll(to: app.buttons.matching(NSPredicate(format: "label CONTAINS 'By the wall'")).firstMatch)).tap()
        wait(text(containing: "Twelve plants"), 20)
        back()
        wait(text(containing: "This summer"), 20)
    }

    func testButtons() throws {
        try openSection()
        settled(wait(app.buttons["Mark as watered"])).tap()
        wait(text(containing: "How many litres"))
        shot("section-fields")
        leaveAndReturn()
        settled(wait(element("section-go"))).tap()
        XCTAssertEqual(wait(element("section-said"), 20).label, "Noted: 5 litres, me, reminder on.")
        // Nothing dangerous happens with one tap, though this server forgot to ask.
        settled(scroll(to: app.buttons["Dig it up"])).tap()
        wait(app.alerts.buttons["Cancel"]).tap()
        settled(scroll(to: app.buttons["Dig it up"])).tap()
        wait(app.alerts.buttons["Dig it up"])
        // Who leaves the app in between is asked again, and the question isn't in the picture iOS makes of the app.
        leaveAndReturn()
        XCTAssertTrue(app.alerts.firstMatch.waitForNonExistence(timeout: 10))
        settled(scroll(to: app.buttons["Dig it up"])).tap()
        wait(app.alerts.buttons["Dig it up"]).tap()
        let said = element("section-said")
        let refused = expectation(for: NSPredicate(format: "label == 'Somebody is still eating from it.'"), evaluatedWith: said)
        wait(for: [refused], timeout: 20)
        shot("section-said")
    }

    private func leaveAndReturn() {
        XCUIDevice.shared.press(.home)
        XCTAssertTrue(app.wait(for: .runningBackground, timeout: 20) || app.state == .runningBackgroundSuspended)
        app.activate()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 20))
    }
}
