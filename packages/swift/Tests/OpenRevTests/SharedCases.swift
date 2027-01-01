import Foundation
import XCTest

@testable import OpenRev

/// Runs packages/sdk-cases/cases.json, tests.json for A/B tests and flags, and forms.json, as the React Native and Kotlin SDKs do.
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

    func testSharedCasesOfTests() throws {
        let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../../sdk-cases/tests.json").standardized
        let all = try XCTUnwrap(try JSONDecoder().decode(JSON.self, from: Data(contentsOf: file)).fields)
        let places = try XCTUnwrap(all["places"]?.items).compactMap(\.fields)
        XCTAssertGreaterThan(places.count, 20)
        for one in places {
            let (key, unit) = (one["key"]!.text!, one["unit"]!.text!)
            XCTAssertEqual(Double(LiveTest.murmur3("\(key):\(unit)")), one["hash"]?.number, "\(key):\(unit)")
            XCTAssertEqual(Double(LiveTest.place(key, unit)), one["place"]?.number, "\(key):\(unit)")
        }
        let cases = try XCTUnwrap(all["cases"]?.items).compactMap(\.fields)
        XCTAssertGreaterThan(cases.count, 15)
        for one in cases { try check(one, one["name"]?.text ?? "?") }
    }

    func testSharedCasesOfForms() throws {
        let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../../sdk-cases/forms.json").standardized
        let all = try XCTUnwrap(try JSONDecoder().decode(JSON.self, from: Data(contentsOf: file)).fields)
        func question(_ fields: JSON) throws -> OpenRev.Form.Question {
            var all: [String: JSON] = ["id": .string("q1"), "title": .string(""), "hint": .string(""), "optional": .bool(false), "options": .array([]), "other": .bool(false), "shuffle": .bool(false), "low": .string(""), "high": .string("")]
            all.merge(fields.fields!) { $1 }
            return try JSONDecoder().decode(OpenRev.Form.Question.self, from: JSONEncoder().encode(all))
        }
        for one in try XCTUnwrap(all["answers"]?.items).compactMap(\.fields) {
            let picked = one["picked"]!.items!.map { $0.text ?? String(Int($0.number!)) }
            XCTAssertEqual(try question(one["question"]!).answer(picked: picked, text: one["text"]!.text!)?.json ?? .null, one["answer"]!, "\(one)")
        }
        for one in try XCTUnwrap(all["options"]?.items).compactMap(\.fields) {
            let wanted = one["options"]!.items!.map { $0.fields?["label"]?.text ?? String(Int($0.number!)) }
            XCTAssertEqual(try question(one["question"]!).offered(other: "Other").map(\.label), wanted)
        }
        let cases = try XCTUnwrap(all["cases"]?.items).compactMap(\.fields)
        XCTAssertGreaterThan(cases.count, 10)
        for one in cases { try check(one, one["name"]?.text ?? "?") }
    }

    private func answers(_ list: JSON) -> [OpenRev.FormAnswer] {
        list.items!.compactMap(\.fields).map { one in
            let q = one["q"]!.text!
            if let choices = one["choices"]?.items { return .choices(q, choices.map { $0.text! }, other: one["text"]?.text) }
            if let score = one["score"]?.number { return .score(q, Int(score)) }
            return .text(q, one["text"]!.text!)
        }
    }

    private func check(_ one: [String: JSON], _ name: String) throws {
        let server = run(try XCTUnwrap(one["steps"]?.items), name)
        let events = server.events
        if let asked = one["asked"]?.number { XCTAssertEqual(Double(server.asked), asked, name) }
        if one["versionOf"] != nil, let last = events.last {
            let version = LiveTest.place("pricing-headline", last["sessionId"]!.text!) < 5000 ? "original" : "new"
            XCTAssertEqual(last["tests"], .object(["pricing-headline": .string(version)]), name)
        }
        for event in events {
            XCTAssertTrue(Self.isUUID(event["id"]?.text), "\(name): the id is a UUID")
        }
        if let counts = one["expectCounts"]?.fields {
            for (goal, count) in counts {
                XCTAssertEqual(Double(events.filter { ($0["name"] ?? $0["type"])?.text == goal }.count), count.number, "\(name): \(goal)")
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

    private func run(_ steps: [JSON], _ name: String) -> FakeServer {
        let app = FakeApp()
        for step in steps.compactMap(\.items) {
            let call = step[0].text!
            let value = step.count > 1 ? step[1] : .null
            if call == "network" { app.server.mode = value.text!; continue }
            if call == "poison" { app.server.poison = value.text!; app.server.poisonStatus = step.count > 2 ? Int(step[2].number!) : 500; continue }
            if call == "restart" { app.kill(); continue }
            if call == "launchURL" { app.launch(url: value.text!); continue }
            if call == "tests" {
                let tests = value.items!.map { test -> JSON in
                    guard var fields = test.fields, let end = fields["endsIn"]?.number else { return test }
                    fields["until"] = .int(Int(app.time.now + end))
                    return .object(fields)
                }
                app.server.set(tests: tests, visits: step.count > 2)
                continue
            }
            if call == "draft" { app.server.set(draft: step[2], secret: value.text!); continue }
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
            case "testsReady":
                let ready = expectation(description: "\(name): ready")
                app.client.testsReady(1000) { ready.fulfill() }
                app.wait(1000)
                wait(for: [ready], timeout: 5)
            case "forms": app.server.set(forms: value)
            case "showForm", "dropForm":
                let shown = Box(FormToShow.unavailable)
                let answered = expectation(description: "\(name): the form")
                app.client.findForm(value.text!) {
                    shown.value = $0
                    answered.fulfill()
                }
                app.settle()
                wait(for: [answered], timeout: 5)
                if step[0].text == "dropForm" { break }
                if case .show(let form) = shown.value { app.client.countForm(form) }
                app.settle()
                var word = "shown"
                if shown.value == .answered { word = "answered" } else if shown.value == .unavailable { word = "unavailable" }
                XCTAssertEqual(word, step[2].text, "\(name): showForm \(value.text!)")
            case "answer":
                let taken = Box<Bool?>(nil)
                app.client.answer(value.text!, answers(step[2]), completed: step.count < 4 || step[3].text != "halfway") { taken.value = $0 }
                if step.count > 3, step[3].text == "fast" { app.wait(1000) } else { app.settle() }
                XCTAssertEqual(taken.value, step.count < 4 || step[3].text != "refused", "\(name): answer \(value.text!)")
            case "on": XCTAssertEqual(.bool(app.client.isOn(value.text!)), step[2], "\(name): on \(value.text!)")
            case "version": XCTAssertEqual(app.client.version(value.text!), step[2].text, "\(name): version \(value.text!)")
            case "seen": app.client.seen(value.text!)
            case "background": app.client.background()
            case "foreground": app.client.foreground()
            default: XCTFail("Unknown step \(call)")
            }
            app.settle()
        }
        return app.server
    }

    static func isUUID(_ text: String?) -> Bool {
        text?.range(of: "^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", options: .regularExpression) != nil
    }
}

/// What a callback said. Read after `settle`, when the client's queue is done with it.
private final class Box<Value>: @unchecked Sendable {
    var value: Value
    init(_ value: Value) { self.value = value }
}
