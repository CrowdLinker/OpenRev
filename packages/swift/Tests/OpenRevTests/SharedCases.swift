import Foundation
import XCTest

@testable import OpenRev

/// Runs packages/sdk-cases/cases.json, as the React Native and Kotlin SDKs do.
final class SharedCases: XCTestCase {
    func testSharedCases() throws {
        let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../../sdk-cases/cases.json").standardized
        let cases = try JSONDecoder().decode([JSON].self, from: Data(contentsOf: file)).compactMap(\.fields)
        XCTAssertGreaterThan(cases.count, 25)
        for one in cases {
            let name = one["name"]?.text ?? "?"
            if one["skip"]?.fields?["swift"] != nil { continue }
            try check(one, name)
        }
        print("Ran \(cases.count) shared cases")
    }

    private func check(_ one: [String: JSON], _ name: String) throws {
        let events = run(try XCTUnwrap(one["steps"]?.items))
        for event in events {
            XCTAssertTrue(Self.isUUID(event["id"]?.text), "\(name): the id is a UUID")
        }
        if let counts = one["expectCounts"]?.fields {
            for (goal, count) in counts {
                XCTAssertEqual(Double(events.filter { $0["name"]?.text == goal }.count), count.number, "\(name): \(goal)")
            }
            return
        }
        var visitors: [String] = []
        var sessions: [String] = []
        func label(_ id: String, _ seen: inout [String], _ prefix: String) -> String {
            guard Self.isUUID(id) else { return id }
            if !seen.contains(id) { seen.append(id) }
            return "\(prefix)\(seen.firstIndex(of: id)! + 1)"
        }
        let lines = events.map { event in
            [
                label(event["visitorId"]!.text!, &visitors, "v"), label(event["sessionId"]!.text!, &sessions, "s"), event["type"]!.text!,
                event["href"]!.text!.replacingOccurrences(of: "app://com.example.app", with: ""),
            ].joined(separator: " ")
        }
        let expected = try XCTUnwrap(one["expect"]?.items)
        XCTAssertEqual(lines, expected.map { $0.text ?? $0.items![0].text! }, name)
        guard lines.count == expected.count else { return }
        for (event, wanted) in zip(events, expected) {
            if let fields = wanted.items?.last { XCTAssertTrue(JSON.object(event).matches(fields), "\(name): \(event) should have \(fields)") }
        }
    }

    private func run(_ steps: [JSON]) -> [[String: JSON]] {
        let app = FakeApp()
        for step in steps.compactMap(\.items) {
            let call = step[0].text!
            let value = step.count > 1 ? step[1] : .null
            if call == "network" { app.server.mode = value.text!; continue }
            if call == "poison" { app.server.poison = value.text!; app.server.poisonStatus = step.count > 2 ? Int(step[2].number!) : 500; continue }
            if call == "restart" { app.kill(); continue }
            if call == "launchURL" { app.launch(url: value.text!); continue }
            if app.client == nil { app.launch() }
            switch call {
            case "wait": app.wait(value.number!)
            case "screen": app.client.screen(value.text!)
            case "track":
                for _ in 0..<Int(step.count > 3 ? step[3].number! : 1) {
                    app.client.track(value.text!, step.count > 2 && step[2] != .null ? step[2] : nil)
                    app.settle()
                }
            case "identify":
                var user = value.fields!
                app.client.identify(
                    userId: user.removeValue(forKey: "user_id")?.text, email: user.removeValue(forKey: "email")?.text,
                    name: user.removeValue(forKey: "name")?.text, image: user.removeValue(forKey: "image")?.text,
                    props: user.isEmpty ? nil : .object(user))
            case "payment":
                let hint = value.fields!
                app.client.payment(email: hint["email"]?.text, ref: hint["ref"]?.text, provider: hint["provider"]?.text)
            case "optOut": app.client.setOptOut(value == .bool(true))
            case "link": app.client.handleURL(value.text!)
            case "installReferrer": app.client.setInstallReferrer(value.text!)
            case "background": app.client.background()
            case "foreground": app.client.foreground()
            default: XCTFail("Unknown step \(call)")
            }
            app.settle()
        }
        return app.server.events
    }

    static func isUUID(_ text: String?) -> Bool {
        text?.range(of: "^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", options: .regularExpression) != nil
    }
}
