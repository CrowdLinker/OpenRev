import XCTest

final class ConnectingUITests: AppTestCase {
    private func enter(_ address: String) {
        wait(element("connect")).tap()
        let field = wait(element("address"))
        field.tap()
        field.typeText(address)
        element("continue").tap()
    }

    func testConnectsByAddressAndToken() throws {
        let token = try key("OWNER_TOKEN")
        try open()
        shot("welcome")
        enter(server + "/workspace/demo-lumen/overview")
        wait(element("found"))
        let field = wait(element("token"))
        field.tap()
        field.typeText("ort_nonsense")
        element("continue").tap()
        wait(element("connection-problem"))
        shot("connect-wrong-token")
        field.tap()
        // Select what's there and type over it.
        field.press(forDuration: 1.2)
        if app.menuItems["Select All"].waitForExistence(timeout: 3) { app.menuItems["Select All"].tap() }
        field.typeText(token)
        element("continue").tap()
        wait(element("headline"), 70)
    }

    func testExplainsAWrongAddress() throws {
        try open()
        enter("http://localhost:9")
        wait(element("connection-problem"), 70)
        shot("connect-problem")
    }

    func testDemoWorksWithoutAServer() throws {
        try open()
        wait(element("demo")).tap()
        wait(element("headline"), 70)
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS '$'")).firstMatch.waitForExistence(timeout: 40))
        go(to: "reports")
        wait(element("chart"), 70)
        go(to: "visitors")
        wait(element("map"), 70)
    }

    /// Without the camera there's another way, and the one to allow it.
    func testScannerWithoutPermission() throws {
        try open(environment: ["CAMERA": "refused"])
        wait(element("connect")).tap()
        wait(element("scan")).tap()
        wait(text(containing: "No access to the camera"))
        XCTAssertTrue(text(containing: "type the address").exists)
        XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Open Settings'")).firstMatch.isHittable)
        shot("scanner-refused")
        app.navigationBars["Scan the code"].buttons["Cancel"].tap()
        wait(element("address"))
    }

    /// Simulators have no camera, which is a case of its own.
    func testScannerWithoutCamera() throws {
        try open()
        wait(element("connect")).tap()
        wait(element("scan")).tap()
        wait(text(containing: "No camera"))
    }

    /// Any other code changes nothing. The right one asks before it connects.
    func testScannerReadsCodes() throws {
        try open(environment: ["CAMERA": "ready"])
        wait(element("connect")).tap()
        wait(element("scan")).tap()
        wait(text(containing: "Point the camera"))
        app.buttons["Another code"].tap()
        wait(text(containing: "That's another code"))
        shot("scanner-other-code")
        app.buttons["The right code"].tap()
        wait(element("pair"))
        XCTAssertFalse(element("headline").exists)
    }

    /// Someone was taken out of their only website: the app still knows it, asks, and says what happened.
    func testSaysWhenNoWebsiteIsLeft() throws {
        try open(as: key("FORMER_TOKEN"))
        wait(text(containing: "has no websites that you can see"), 70)
        shot("no-websites")
        app.buttons["Settings"].firstMatch.tap()
        wait(app.buttons["Disconnect"])
    }

    func testAsksBeforePairing() throws {
        let code = String(repeating: "ab", count: 20)
        try open(environment: ["CAMERA": "ready"])
        wait(element("connect"))
        XCUIDevice.shared.system.open(URL(string: "openrev://connect?url=\(server)&code=\(code)")!)
        let open = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons["Open"]
        if open.waitForExistence(timeout: 5) { open.tap() }
        wait(element("pair")).tap()
        // The code is made up, so the server refuses it and the app says why.
        wait(text(containing: "expired"), 60)
        shot("pair")
        XCTAssertFalse(element("headline").exists)
        // It can't work a second time.
        XCTAssertFalse(element("pair").exists)
        element("scan-again").tap()
        wait(app.buttons["The right code"]).tap()
        wait(element("pair"))
    }
}
