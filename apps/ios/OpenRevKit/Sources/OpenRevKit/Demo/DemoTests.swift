import Foundation

// The demo's A/B tests and flags. They can be stopped and turned on and off: the transport remembers it until the app is
// closed. Sentences are the server's (test-result.ts and test-results.ts).

struct DemoTest: Sendable {
    struct Side: Sendable {
        let visitors: Double
        let conversions: Double
        /// Minor units, and the spread of what single buyers paid.
        var money = 0.0
        var spread = 0.0
        var rate: Double { visitors > 0 ? conversions / visitors : 0 }
    }

    let key: String
    var kind = "test"
    let name: String
    var about: String?
    var status = "draft"
    var pages: [String] = []
    var goal: String?
    var weeks: Int?
    var share = 50
    var startedDaysAgo: Double?
    var endedDaysAgo: Double?
    /// `new` or `none`, for one that's decided.
    var verdict: String?
    var original = Side(visitors: 0, conversions: 0)
    var new = Side(visitors: 0, conversions: 0)
}

extension DemoCatalog {
    var tests: [DemoTest] {
        id == Self.lumen.id
            ? [
                .init(
                    key: "shorter-signup", name: "Shorter sign-up form", about: "Only asks for an email. The name comes later.", status: "live", pages: ["/signup"], goal: "signup", weeks: 3,
                    startedDaysAgo: 8.3, original: .init(visitors: 486, conversions: 118), new: .init(visitors: 471, conversions: 126)),
                .init(
                    key: "yearly-first", name: "Yearly prices first", about: "The pricing page opens with the yearly plans.", status: "ended", pages: ["/pricing"], weeks: 4, startedDaysAgo: 30.4,
                    endedDaysAgo: 2.4, verdict: "new", original: .init(visitors: 2041, conversions: 41, money: 262_900, spread: 92_000_000),
                    new: .init(visitors: 2018, conversions: 68, money: 571_200, spread: 176_000_000)),
                .init(
                    key: "green-button", name: "Green button on the homepage", status: "ended", pages: ["/"], goal: "signup", weeks: 2, startedDaysAgo: 75, endedDaysAgo: 61, verdict: "none",
                    original: .init(visitors: 2604, conversions: 131), new: .init(visitors: 2588, conversions: 138)),
                .init(key: "new-editor", kind: "flag", name: "New report editor", about: "For a part of the visitors, before everyone gets it.", status: "live", share: 25, startedDaysAgo: 12),
                .init(key: "winter-banner", kind: "flag", name: "Winter banner", status: "draft", share: 100),
            ]
            : [
                .init(
                    key: "free-shipping-line", name: "Free shipping line in the cart", status: "live", pages: ["/cart"], weeks: 4, startedDaysAgo: 11.6, original: .init(visitors: 322, conversions: 29),
                    new: .init(visitors: 335, conversions: 33)),
                .init(key: "gift-wrap", kind: "flag", name: "Gift wrapping", about: "Shows the choice at checkout.", status: "live", share: 100, startedDaysAgo: 34),
            ]
    }
}

/// What somebody changed in the demo.
struct DemoChanges: Sendable {
    var stopped: [String: Int64] = [:]
    var flags: [String: Bool] = [:]
}

struct DemoTests {
    typealias JSON = [String: Any]

    let catalog: DemoCatalog
    let now: Int64
    let changes: DemoChanges

    private func ago(_ days: Double?) -> Int64? { days.map { now - Int64($0 * Double(DemoWorld.dayLength)) } }

    private func outcome(_ test: DemoTest) -> (code: String, text: String)? {
        if changes.stopped[test.key] != nil { return ("stopped", "Stopped before its end") }
        return switch test.verdict {
        case "new": ("new", "The new version won")
        case "none": ("none", "No winner")
        default: nil
        }
    }

    private func status(_ test: DemoTest) -> String {
        if let isOn = changes.flags[test.key] { return isOn ? "live" : "draft" }
        return changes.stopped[test.key] != nil ? "ended" : test.status
    }

    func json(_ test: DemoTest) -> JSON {
        let outcome = outcome(test)
        let isFlag = test.kind == "flag"
        let ended = changes.stopped[test.key] ?? ago(test.endedDaysAgo)
        let started = ago(test.startedDaysAgo)
        return [
            "id": DemoWorld.id("test", catalog.id, catalog.tests.firstIndex { $0.key == test.key } ?? 0), "key": test.key, "kind": test.kind, "name": test.name, "about": test.about ?? NSNull(),
            "status": status(test), "pages": test.pages, "not": [String](), "goal": test.goal ?? NSNull(), "weeks": test.weeks ?? NSNull(),
            "versions": [
                ["name": isFlag ? "off" : "original", "share_percent": 100 - test.share], ["name": isFlag ? "on" : "new", "share_percent": test.share],
            ], "started_at": started ?? NSNull(), "ends_at": started.flatMap { start in test.weeks.map { start + Int64($0) * 7 * DemoWorld.dayLength } } ?? NSNull(),
            "ended_at": ended ?? NSNull(), "kept_at": NSNull(), "updated_at": ended ?? started ?? now, "outcome": outcome?.text ?? NSNull(), "outcome_code": outcome?.code ?? NSNull(),
        ]
    }

    func list() -> [JSON] { catalog.tests.map(json) }

    func detail(_ key: String) -> JSON? {
        guard let test = catalog.tests.first(where: { $0.key == key || json($0)["id"] as? String == key }) else { return nil }
        var answer: JSON = ["test": json(test), "ask": ask(test)]
        if test.kind == "test" { answer["report"] = report(test) }
        return answer
    }

    private func ask(_ test: DemoTest) -> JSON {
        func question(_ title: String, _ text: String, _ button: String) -> JSON { ["title": title, "text": text, "button": button] }
        switch (test.kind, status(test)) {
        case ("flag", "live"):
            return ["off": question("Turn the flag off", "Within about 90 seconds, nobody has it any more. A page that's open keeps it until it's loaded again.", "Turn off")]
        case ("flag", _): return ["on": question("Turn the flag on", "\(test.share)% of your visitors get it within about 90 seconds.", "Turn on")]
        case (_, "live"):
            let text = "It ends without a result, and can't go on later. If the numbers just look good or bad so far, let it run: that often changes, and a test that does clear harm stops by itself."
            return ["stop": question("Stop the test", text, "Stop it")]
        default: return [:]
        }
    }

    private func report(_ test: DemoTest) -> JSON {
        let stopped = changes.stopped[test.key]
        let state = stopped != nil ? "stopped" : test.verdict != nil ? "decided" : "running"
        let end = stopped ?? ago(test.endedDaysAgo)
        let final = end.map { $0 + 30 * DemoWorld.dayLength }
        let decides = stopped != nil ? nil : ago(test.startedDaysAgo).flatMap { start in test.weeks.map { start + Int64($0 * 7 + 1) * DemoWorld.dayLength } }
        let (a, b) = (test.original, test.new)
        let did = test.goal.map { "reached “\($0)”" } ?? "bought"
        func percent(_ value: Double) -> String { String(format: "%.2f", value * 100) + "%" }
        let rates = "\(percent(b.rate)) against \(percent(a.rate))"
        let words =
            switch (state, test.verdict) {
            case ("running", _):
                ("Still running", "There's a result a day after its end. Looking every day and stopping at the first good one often picks a winner by chance.")
            case ("stopped", _):
                (
                    "Stopped before its end",
                    "So it has no result: with fewer visitors than planned, a difference is often chance. To find out, make a new test and let it run."
                )
            case (_, "new"):
                (
                    "The new version won",
                    "More visitors \(did): \(rates). Build the change into your website. Until then, you can show the new version to everyone in OpenRev's dashboard."
                )
            default:
                (
                    "No winner",
                    "The difference can be chance: \(rates) \(did). Most tests end like this. Keep the version you like better, or try a bigger change."
                )
            }
        var json: JSON = [
            "state": state, "verdict": (state == "decided" ? test.verdict : nil) ?? NSNull(), "answer": words.0, "advice": words.1, "goal": test.goal ?? NSNull(),
            "early": final.map { now < $0 } ?? false, "decides_at": decides ?? NSNull(), "final_at": final ?? NSNull(), "counts": "visitors", "warnings": [String](),
        ]
        let sides = [("original", a), ("new", b)]
        guard state != "running" else {
            json["versions"] = sides.map { ["name": $0.0, "visitors": $0.1.visitors] as JSON }
            json["conversions"] = a.conversions + b.conversions
            return json
        }
        let hasMoney = a.money > 0 && b.money > 0
        json["versions"] = sides.map { name, side -> JSON in
            var version: JSON = ["name": name, "visitors": side.visitors, "conversions": side.conversions, "rate": side.rate]
            if hasMoney {
                version["money"] = side.money
                version["money_per_visitor"] = side.money / side.visitors
            }
            return version
        }
        guard state == "decided" else { return json }
        let ratio = b.rate / a.rate
        let error = 1.959964 * (1 / a.conversions - 1 / a.visitors + 1 / b.conversions - 1 / b.visitors).squareRoot()
        json["difference"] = ["change": ratio - 1, "low": ratio * exp(-error) - 1, "high": ratio * exp(error) - 1]
        if hasMoney {
            let change = b.money / b.visitors - a.money / a.visitors
            let error = 1.959964 * (a.spread / a.visitors * 0.02 + b.spread / b.visitors * 0.034).squareRoot()
            json["money_difference"] = ["change": change, "low": change - error, "high": change + error]
            json["currency"] = catalog.currency
        }
        return json
    }
}
