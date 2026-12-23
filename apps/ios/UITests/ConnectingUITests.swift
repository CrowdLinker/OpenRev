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
        wait(element("headline"), 40)
    }

    func testExplainsAWrongAddress() throws {
        try open()
        enter("http://localhost:9")
        wait(element("connection-problem"), 30)
        shot("connect-problem")
    }

    func testDemoWorksWithoutAServer() throws {
        try open()
        wait(element("demo")).tap()
        wait(element("headline"), 40)
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS '$'")).firstMatch.waitForExistence(timeout: 40))
        go(to: "reports")
        wait(element("chart"), 30)
        go(to: "visitors")
        wait(element("map"), 30)
    }

    func testAsksBeforePairing() throws {
        let code = String(repeating: "ab", count: 20)
        try open()
        wait(element("connect"))
        XCUIDevice.shared.system.open(URL(string: "openrev://connect?url=\(server)&code=\(code)")!)
        let open = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons["Open"]
        if open.waitForExistence(timeout: 5) { open.tap() }
        wait(element("pair")).tap()
        // The code is made up, so the server refuses it and the app says why.
        wait(text(containing: "expired"), 60)
        shot("pair")
        XCTAssertFalse(element("headline").exists)
    }
}
