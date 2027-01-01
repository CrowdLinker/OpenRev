import Foundation
import Testing
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
@testable import OpenRevKit

/// The demo inside the app must answer what a real OpenRev answers for the same visits: it's what App Review and people
/// without a server see. These compare every field the app reads.
@Suite(.enabled(if: TestServer.isRunning))
struct ParityTests {
    let server: TestServer
    init() throws { server = try TestServer.read() }

    /// The demo's visits lead up to today. So a test that runs past midnight must keep to the day the server got them.
    static let written = (try? TestServer.read().written) ?? .now
    static let demo = DemoTransport(writtenAt: written)
    static let day = CalendarDay(written, in: TimeZone(identifier: "America/New_York")!)
    /// Periods that are over: what happens while the test runs can't change them.
    static let periods: [Period] = [
        .custom(day.adding(days: -1), day.adding(days: -1)), .custom(day.adding(days: -8), day.adding(days: -2)), .custom(day.adding(days: -70), day.adding(days: -20)),
        .custom(day.adding(days: -300), day.adding(days: -100)),
    ]
    static let filters: [[Filter]] = [
        [], [Filter(.country, ["US", "DE"])], [Filter(.source, .isNot, ["Google"]), Filter(.device, ["mobile"])],
        [Filter(.page, .contains, ["blog"])], [Filter(.goal, ["signup"])], [Filter(.entryPage, ["/"]), Filter(.channel, .doesNotContain, ["Search"])],
    ]

    /// `sorted` is for lists whose equal rows come in any order.
    func compare<Value>(_ endpoint: Endpoint<Value>, sorted: Bool = false) async throws {
        // The server gets each sale and visit when its time comes, a moment after the demo counts it. Between the two
        // they differ, but not for long: a real difference is still there later.
        for wait in [3, 8] {
            if try await differences(endpoint, sorted).isEmpty { return }
            try await Task.sleep(for: .seconds(wait))
        }
        let found = try await differences(endpoint, sorted)
        #expect(found.isEmpty, "\(found.joined(separator: "\n"))")
    }

    private func differences<Value>(_ endpoint: Endpoint<Value>, _ sorted: Bool) async throws -> [String] {
        async let realAnswer = Client(address: server.address(), token: server.ownerToken, transport: NetworkTransport()).load(endpoint)
        async let demoAnswer = Client(address: DemoTransport.address, token: DemoTransport.token, transport: Self.demo).load(endpoint)
        let (real, demo) = (try await realAnswer, try await demoAnswer)
        let (a, b) = (Self.fields(real.value, sorted), Self.fields(demo.value, sorted))
        // The icon of a group that isn't a source is any of its sources': the app doesn't show it.
        let unusedIcon = endpoint.query.contains { $0.name == "group" && $0.value != "source" }
        let here = Self.stillHere(a, b)
        var problems = here.count > 12 ? ["\(here.count) people can't all be in the middle of a visit"] : []
        var differences = zip(a, b).filter { one, other in !here.contains { one.path.hasPrefix($0) } }.filter { !Self.same($0, $1) && !(unusedIcon && $0.path.hasSuffix(".meta") && $1.path == $0.path) }.map { "\($0.path): \($0.value), not \($1.path == $0.path ? "" : $1.path + ": ")\($1.value)" }
        if a.count != b.count { differences.insert("\(a.count) fields, not \(b.count)", at: 0) }
        let query = endpoint.query.map { "\($0.name)=\($0.value ?? "")" }.joined(separator: "&")
        if !differences.isEmpty { problems.append("\(endpoint.path)?\(query)\n\(differences.prefix(12).joined(separator: "\n"))\n(\(differences.count) in all; server first)") }
        let before = zip(Self.fields(real.report.previous as Any, false), Self.fields(demo.report.previous as Any, false)).filter { !Self.same($0, $1) }
        if !before.isEmpty { problems.append("The period before of \(endpoint.path)?\(query): \(before)") }
        if let currency = real.report.currency, currency != demo.report.currency { problems.append("\(currency) isn't the currency of \(endpoint.path)") }
        return problems
    }

    typealias Field = (path: String, value: String)

    static func same(_ a: Field, _ b: Field) -> Bool {
        if a.path != b.path { return false }
        if a.value == b.value { return true }
        guard let a = Double(a.value), let b = Double(b.value) else { return false }
        return abs(a - b) <= max(1e-6, abs(a) * 1e-9)
    }

    /// The rows of people in the middle of a visit. The server got the whole visit in advance, with its end and what
    /// they'll do until then, such as signing up; the demo only knows what happened so far.
    static func stillHere(_ a: [Field], _ b: [Field]) -> [String] {
        zip(a, b).compactMap { real, demo in
            guard real.path == demo.path, real.path.hasSuffix("].lastSeen"), let ends = Double(real.value), let seen = Double(demo.value) else { return nil }
            return min(ends, seen) > written.timeIntervalSince1970 ? String(real.path.dropLast("lastSeen".count)) : nil
        }
    }

    /// Everything in a value, as text.
    static func fields(_ value: Any, _ sorted: Bool, _ path: String = "") -> [Field] {
        let mirror = Mirror(reflecting: value)
        switch value {
        case let date as Date: return [(path, String(date.timeIntervalSince1970))]
        case let properties as [String: String]: return properties.sorted { $0.key < $1.key }.map { ("\(path).\($0.key)", $0.value) }
        default: break
        }
        switch mirror.displayStyle {
        case .optional: return mirror.children.first.map { fields($0.value, sorted, path) } ?? [(path, "nil")]
        case .collection:
            var items = mirror.children.map { fields($0.value, sorted) }
            if sorted { items.sort { ($0.first?.value ?? "") < ($1.first?.value ?? "") } }
            return items.enumerated().flatMap { index, item in item.map { ("\(path)[\(index)]\($0.path)", $0.value) } }
        case .struct where !mirror.children.isEmpty: return mirror.children.flatMap { fields($0.value, sorted, "\(path).\($0.label ?? "")") }
        default: return [(path, "\(value)")]
        }
    }

    private func scope(_ website: String, _ period: Period, _ filters: [Filter] = []) -> Scope { Scope(websiteID: website, period: period, filters: filters) }

    @Test(arguments: periods, filters) func totals(period: Period, filters: [Filter]) async throws {
        try await compare(.overview(scope("demo-lumen", period, filters)))
        try await compare(.timeseries(scope("demo-lumen", period, filters)))
    }

    /// Which days a period means today. The last 24 hours and all time begin at a moment, not at a day.
    @Test(arguments: Period.presets.filter { ![.last24Hours, .allTime].contains($0) }) func days(period: Period) async throws {
        for _ in 0..<2 {
            let real = try await server.client().load(.overview(scope("demo-lumen", period))).report.range
            let demo = try await Client(address: DemoTransport.address, token: DemoTransport.token, transport: Self.demo).load(.overview(scope("demo-lumen", period))).report.range
            // Once more, in case midnight fell between the two.
            if real != demo { continue }
            #expect(real != nil)
            return
        }
        Issue.record("\(period.code) covers other days in the demo")
    }

    @Test(arguments: ReportDimension.allCases) func breakdowns(dimension: ReportDimension) async throws {
        for (period, filters) in [(Self.periods[1], Self.filters[0]), (Self.periods[2], Self.filters[1]), (Self.periods[2], Self.filters[3])] {
            try await compare(.breakdown(dimension, scope("demo-lumen", period, filters), limit: 1000), sorted: true)
        }
    }

    @Test(arguments: BreakdownSort.allCases) func order(sort: BreakdownSort) async throws {
        try await compare(.breakdown(.source, scope("demo-lumen", Self.periods[2]), sort: sort, limit: 5))
    }

    @Test(arguments: periods) func money(period: Period) async throws {
        try await compare(.mrr(scope("demo-lumen", period)))
        for group in AcquisitionGroup.allCases {
            try await compare(.mrrBreakdown(scope("demo-lumen", period), by: group), sorted: true)
            try await compare(.lifetimeValue(scope("demo-lumen", period), by: group), sorted: true)
        }
        try await compare(.payments(scope("demo-lumen", period), limit: 100))
    }

    @Test(arguments: periods, ["demo-funnel-paid", "demo-funnel-blog"]) func funnels(period: Period, funnel: String) async throws {
        try await compare(.funnel(funnel, scope("demo-lumen", period)))
        try await compare(.funnel(funnel, scope("demo-lumen", period, Self.filters[1])))
    }

    @Test func people() async throws {
        let period = Self.periods[1]
        try await compare(.funnels(websiteID: "demo-lumen"))
        try await compare(.visitors(scope("demo-lumen", period)))
        try await compare(.visitors(scope("demo-lumen", period), customersOnly: true, limit: 20, offset: 20))
        try await compare(.visitors(scope("demo-lumen", period), goal: "signup"))
        let customers = try await server.client().load(.visitors(scope("demo-lumen", period), customersOnly: true, limit: 20)).value.items
            .filter { ($0.lastSeen ?? .distantPast) < Self.written }.prefix(3)
        #expect(customers.count == 3)
        for customer in customers { try await compare(.visitor(customer.id, websiteID: "demo-lumen")) }
    }

    @Test(arguments: periods) func discovery(period: Period) async throws {
        let scope = scope("demo-lumen", period)
        for sort in KeywordSort.allCases { try await compare(.searchKeywords(scope, sort: sort), sorted: true) }
        try await compare(.searchKeywords(scope, limit: 3))
        for category in [nil] + CrawlerCategory.allCases.map(Optional.some) { try await compare(.crawlers(scope, category: category), sorted: true) }
        for platform in [nil] + SocialPost.Platform.allCases.map(Optional.some) { try await compare(.social(scope, platform: platform)) }
        try await compare(.notes(scope))
        for filters in Self.filters { try await compare(.goalProperties("signup", self.scope("demo-lumen", period, filters)), sorted: true) }
        try await compare(.goalProperties("no such: goal/1", scope))
    }

    static let costFilters: [[Filter]] = [[], [Filter(.channel, .contains, ["Paid"])], [Filter(.source, .isNot, ["Google"])], [Filter(.country, ["US"])]]

    @Test(arguments: periods, MoneyGroup.sources) func profit(period: Period, group: MoneyGroup) async throws {
        for filters in Self.costFilters { try await compare(.profit(scope("demo-lumen", period, filters), by: group, limit: 1000), sorted: true) }
        try await compare(.retention(scope("demo-lumen", period), by: group), sorted: true)
        try await compare(.profit(scope("demo-fable", period), by: group), sorted: true)
    }

    @Test(arguments: MoneyGroup.sources) func retention(group: MoneyGroup) async throws {
        try await compare(.retention(scope("demo-lumen", .custom(Self.day.adding(days: -450), Self.day.adding(days: -1))), by: group), sorted: true)
        try await compare(.retention(scope("demo-lumen", Self.periods[2], Self.filters[1]), by: group), sorted: true)
    }

    @Test(arguments: periods) func insights(period: Period) async throws {
        try await compare(.traced(scope("demo-lumen", period)), sorted: true)
        for filters in Self.filters.prefix(3) { try await compare(.timing(scope("demo-lumen", period, filters))) }
        try await compare(.timing(scope("demo-fable", period)))
        for sort in AIPageSort.allCases { try await compare(.aiPages(scope("demo-lumen", period), sort: sort)) }
        try await compare(.aiPages(scope("demo-lumen", period), unvisited: true))
    }

    @Test func notes() async throws {
        for website in ["demo-lumen", "demo-fable"] {
            let notes = try await server.client().load(.notes(scope(website, .custom(Self.day.adding(days: -300), Self.day)))).value.items
            #expect(!notes.isEmpty)
            for note in notes { try await compare(.noteEffect(note.id, websiteID: website)) }
        }
    }

    @Test func shop() async throws {
        for period in Self.periods.dropFirst() {
            try await compare(.overview(scope("demo-fable", period)))
            try await compare(.timeseries(scope("demo-fable", period), by: .week))
            try await compare(.breakdown(.country, scope("demo-fable", period)), sorted: true)
            try await compare(.searchKeywords(scope("demo-fable", period)), sorted: true)
            try await compare(.crawlers(scope("demo-fable", period)), sorted: true)
            try await compare(.social(scope("demo-fable", period)))
            try await compare(.notes(scope("demo-fable", period)))
        }
    }
}
