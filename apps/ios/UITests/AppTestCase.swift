import XCTest

/// Starts the app the way a test needs it, against the server of scripts/test-server.mjs.
@MainActor
class AppTestCase: XCTestCase {
    nonisolated static let environment = ProcessInfo.processInfo.environment
    var app: XCUIApplication!
    var isPad: Bool { UIDevice.current.userInterfaceIdiom == .pad }

    var server: String { Self.environment["OPENREV_URL"] ?? "http://localhost:4100" }

    func key(_ name: String) throws -> String {
        try XCTUnwrap(Self.environment[name].flatMap { $0.isEmpty ? nil : $0 }, "Start scripts/test-server.mjs and set TEST_RUNNER_\(name)")
    }

    static let websites = """
        [{"id":"demo-lumen","domain":"lumen.example","name":"Lumen","timezone":"America/New_York","currency":"USD"},
        {"id":"demo-fable","domain":"fableandclay.example","name":"Fable & Clay","timezone":"Europe/Paris","currency":"EUR"},
        {"id":"test-empty","domain":"test-empty.example","name":"Blank Slate","timezone":"Asia/Tokyo","currency":"USD"},
        {"id":"test-huge","domain":"test-huge.example","name":"Colossal Conglomerate International","timezone":"Asia/Tokyo","currency":"JPY"}]
        """

    override func setUp() async throws {
        continueAfterFailure = false
        app = XCUIApplication()
        app.launchArguments = ["-ui-testing"]
        XCUIDevice.shared.orientation = isPad ? .landscapeLeft : .portrait
    }

    /// What the screen showed when a test failed.
    override func tearDown() async throws {
        guard let testRun, testRun.totalFailureCount > 0 else { return }
        shot("failed-" + name.filter { $0.isLetter || $0 == " " }.replacingOccurrences(of: " ", with: "-"))
    }

    /// Opens the app, already connected to `token`'s websites.
    func open(as token: String? = nil, path: String = "", website: String = "demo-lumen", arguments: [String] = [], environment: [String: String] = [:]) throws {
        app.launchArguments += arguments
        if let token {
            app.launchEnvironment["SERVER_URL"] = server + path
            app.launchEnvironment["SERVER_TOKEN"] = token
            // The website to show comes first.
            let all = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(Self.websites.utf8)) as? [[String: String]])
            let sorted = all.filter { $0["id"] == website } + (token.hasPrefix("or_") ? [] : all.filter { $0["id"] != website })
            app.launchEnvironment["SERVER_SITES"] = String(decoding: try JSONSerialization.data(withJSONObject: sorted), as: UTF8.self)
        }
        for (name, value) in environment { app.launchEnvironment[name] = value }
        app.launch()
    }

    func element(_ id: String) -> XCUIElement { app.descendants(matching: .any).matching(identifier: id).firstMatch }

    @discardableResult
    func wait(_ element: XCUIElement, _ seconds: TimeInterval = 20, file: StaticString = #filePath, line: UInt = #line) -> XCUIElement {
        XCTAssertTrue(element.waitForExistence(timeout: seconds), "\(element) didn't show up", file: file, line: line)
        return element
    }

    func text(containing text: String) -> XCUIElement { app.staticTexts.matching(NSPredicate(format: "label CONTAINS[c] %@", text)).firstMatch }

    func go(to section: String) {
        if isPad, !app.tabBars.firstMatch.exists {
            let sidebar = app.collectionViews.containing(.any, identifier: "section-today").firstMatch
            // In portrait and narrow windows the sidebar hides.
            if !sidebar.waitForExistence(timeout: 5) { app.navigationBars.buttons["ToggleSidebar"].firstMatch.tap() }
            wait(sidebar)
            tapInSidebar("section-\(section)")
        } else if !["today", "reports", "revenue", "visitors", "more"].contains(section) {
            // Behind "More", which may still show one of its screens: a second tap leaves that.
            wait(app.tabBars.buttons["More"]).tap()
            let place = element("place-\(section)")
            if !place.waitForExistence(timeout: 5) { app.tabBars.buttons["More"].tap() }
            settled(scroll(to: place)).tap()
        } else {
            wait(app.tabBars.buttons[section.capitalized]).tap()
        }
    }

    /// The iPad's list beside the screens. Its last rows are below the edge. A label's parts can't be tapped, its row can.
    func tapInSidebar(_ identifier: String) {
        let sidebar = app.collectionViews.containing(.any, identifier: "section-today").firstMatch
        let row = app.collectionViews.cells.containing(.any, identifier: identifier).firstMatch
        // Once it scrolled, the first row can be gone, and with it what the list is found by.
        let visible = wait(sidebar).frame.insetBy(dx: 0, dy: 20)
        let from = app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: visible.midX, dy: visible.midY + 150))
        let to = app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: visible.midX, dy: visible.midY - 150))
        for _ in 0..<6 where !(row.exists && visible.contains(CGPoint(x: row.frame.midX, y: row.frame.midY))) { from.press(forDuration: 0.05, thenDragTo: to) }
        wait(row)
        settled(row).coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
    }

    /// Scrolls until it can be touched: down, and back up when a swipe or a report that just arrived took it past the top.
    @discardableResult
    func scroll(to element: XCUIElement, file: StaticString = #filePath, line: UInt = #line) -> XCUIElement {
        for _ in 0..<14 {
            if element.waitForExistence(timeout: 1.5), element.isHittable { return element }
            if element.exists, !element.frame.isEmpty, element.frame.midY < app.frame.height * 0.3 { app.swipeDown(velocity: .slow) } else { app.swipeUp(velocity: .slow) }
        }
        XCTFail("\(element) didn't show up", file: file, line: line)
        return element
    }

    /// The first payment that says where it came from: that one has a visitor. The newest can all be renewals nobody knows
    /// the source of.
    var tracedSale: XCUIElement { app.buttons.matching(NSPredicate(format: "label CONTAINS 'from '")).firstMatch }

    /// Waits until something stopped moving, so a tap lands on it.
    @discardableResult
    func settled(_ element: XCUIElement) -> XCUIElement {
        var last = element.frame
        for _ in 0..<15 {
            Thread.sleep(forTimeInterval: 0.7)
            let now = element.frame
            if now == last { break }
            last = now
        }
        return element
    }

    /// Chooses a figure for the chart. On a busy machine a tap can get lost while the page still fills in.
    func choose(metric: String) {
        let tile = scroll(to: element("metric-\(metric)"))
        for _ in 0..<3 {
            settled(tile).tap()
            let chosen = expectation(for: NSPredicate(format: "isSelected == true"), evaluatedWith: tile)
            if XCTWaiter().wait(for: [chosen], timeout: 8) == .completed { return }
        }
        XCTFail("\(metric) can't be chosen")
    }

    func back() { app.navigationBars.buttons.matching(NSPredicate(format: "identifier == 'BackButton' OR label == 'Back'")).firstMatch.tap() }

    /// The player drew a page. Its texts can all be there, for VoiceOver too, while the screen stays empty.
    func drewPage(file: StaticString = #filePath, line: UInt = #line) {
        var share = 1.0
        for _ in 0..<10 {
            share = largestColorShare(of: app.webViews.firstMatch.screenshot())
            if share < 0.985 { return }
            Thread.sleep(forTimeInterval: 1)
        }
        XCTFail("The player shows one color: \(share)", file: file, line: line)
    }

    /// How much of the page is its most common color. Only the middle of the upper half counts: next to the page is
    /// the player's own background, and below it are the buttons.
    private func largestColorShare(of picture: XCUIScreenshot) -> Double {
        let side = 160
        guard let whole = picture.image.cgImage else { return 1 }
        let width = CGFloat(whole.width), height = CGFloat(whole.height)
        guard let part = whole.cropping(to: CGRect(x: width * 0.35, y: height * 0.05, width: width * 0.3, height: height * 0.45)) else { return 1 }
        var bytes = [UInt8](repeating: 0, count: side * side * 4)
        let isDrawn = bytes.withUnsafeMutableBytes { memory in
            guard let context = CGContext(data: memory.baseAddress, width: side, height: side, bitsPerComponent: 8, bytesPerRow: side * 4, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return false }
            context.interpolationQuality = .none
            context.draw(part, in: CGRect(x: 0, y: 0, width: side, height: side))
            return true
        }
        guard isDrawn else { return 1 }
        var counts: [Int: Int] = [:]
        for index in stride(from: 0, to: bytes.count, by: 4) { counts[Int(bytes[index] / 32) * 64 + Int(bytes[index + 1] / 32) * 8 + Int(bytes[index + 2] / 32), default: 0] += 1 }
        return Double(counts.values.max() ?? 0) / Double(side * side)
    }

    /// Saves a picture where the job picks it up, and in the test's results.
    func shot(_ name: String) {
        // Let charts and pushes settle.
        Thread.sleep(forTimeInterval: 1.2)
        let picture = XCUIScreen.main.screenshot()
        let attachment = XCTAttachment(screenshot: picture)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
        if let folder = Self.environment["SCREENSHOTS"] { try? picture.pngRepresentation.write(to: URL(fileURLWithPath: "\(folder)/\(name).png")) }
    }
}
