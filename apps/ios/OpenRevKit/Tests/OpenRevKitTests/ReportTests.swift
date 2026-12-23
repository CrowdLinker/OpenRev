import Foundation
import Testing
@testable import OpenRevKit

@Suite struct ReportTests {
    private func read<T: Decodable>(_ json: String, as type: T.Type = T.self) throws -> T { try JSONDecoder().decode(type, from: Data(json.utf8)) }

    @Test func numbersFromEveryDatabase() throws {
        let metrics: Metrics = try read(#"{"visitors":"12","sessions":13.0,"pageviews":14,"bounce_rate":"0.5","revenue":"4200","refunds":800,"payments":5}"#)
        #expect(metrics.visitors == 12 && metrics.sessions == 13 && metrics.bounceRate == 0.5)
        #expect(metrics.averageOrder == 1000)
    }

    @Test func missingRevenueIsNotZero() throws {
        let metrics: Metrics = try read(#"{"visitors":3}"#)
        #expect(metrics.revenue == nil && metrics.conversionRate == nil && metrics.averageOrder == nil)
        #expect(throws: DecodingError.self) { try read("{}", as: Metrics.self) }
    }

    @Test func enormousNumbers() throws {
        #expect(try read(#"{"visitors":1e300}"#, as: Metrics.self).visitors == .max)
    }

    @Test func anonymousNamesMatchTheDashboard() {
        // What visitorName() in src/dashboard/lib/format.ts returns for them.
        #expect(VisitorName.of(id: "9381c42b-b95a-4d8d-af03-9652c89b9c8b", name: nil, email: nil) == "Lucky Koala")
        #expect(VisitorName.of(id: "ecc28322-fc58-4afc-a947-7a4ca2c877bf", name: nil, email: nil) == "Eager Tiger")
        #expect(VisitorName.of(id: "visitor-é", name: nil, email: nil) == "Bright Tiger")
        #expect(VisitorName.of(id: "x", name: "Ada", email: "a@example.com") == "Ada")
        #expect(VisitorName.of(id: "x", name: nil, email: "a@example.com") == "a@example.com")
    }

    @Test func queries() {
        let scope = Scope(websiteID: "a", period: .custom(CalendarDay("2026-02-10")!, CalendarDay("2026-02-01")!))
            .filtered(by: Filter(.page, .contains, ["/a+b"])).filtered(by: Filter(.page, .contains, ["/a+b"]))
        #expect(scope.filters.count == 1)
        let query = Dictionary(uniqueKeysWithValues: Endpoint<Metrics>.overview(scope).query.map { ($0.name, $0.value) })
        #expect(query == ["websiteId": "a", "from": "2026-02-01", "to": "2026-02-10", "filters": #"[{"dim":"page","op":"contains","values":["/a+b"]}]"#, "compare": "elapsed"])
        var full = Scope(websiteID: nil, period: .today)
        for i in 0..<20 { full = full.filtered(by: Filter(.page, ["\(i)"])) }
        #expect(full.filters.count == Scope.maximumFilters)
    }

    @Test func days() {
        #expect(CalendarDay("2026-12-31")!.adding(days: 1).description == "2027-01-01")
        #expect(CalendarDay("2026-12-22T15:00") == CalendarDay(year: 2026, month: 12, day: 22))
        #expect(CalendarDay("nonsense") == nil && CalendarDay("2026-13-01") == nil)
        #expect(Period.custom(CalendarDay("2026-01-01")!, CalendarDay("2026-01-31")!).granularities().contains(.hour))
        #expect(!Period.custom(CalendarDay("2026-01-01")!, CalendarDay("2026-02-01")!).granularities().contains(.hour))
    }

    /// The demo answers everything the app asks.
    @Test func demoHasEverything() async throws {
        let client = Client(address: DemoTransport.address, token: DemoTransport.token, transport: DemoTransport.shared)
        for website in try await client.load(.websites()).value.items {
            for period in Period.presets {
                let scope = Scope(websiteID: website.id, period: period)
                let overview = try await client.load(.overview(scope))
                #expect(period == .today || overview.value.visitors > 0)
                #expect(overview.report.currency == website.currency)
                #expect(try await client.load(.timeseries(scope)).value.items.count > 0)
            }
            let scope = Scope(websiteID: website.id, period: .last30Days)
            for dimension in ReportDimension.allCases { _ = try await client.load(.breakdown(dimension, scope)) }
            #expect(try await client.load(.payments(scope)).value.items.count > 10)
            #expect(try await client.load(.realtime(websiteID: website.id)).value.payments != nil)
            let someone = try #require(try await client.load(.visitors(scope, customersOnly: true)).value.items.first)
            #expect(try await client.load(.visitor(someone.id, websiteID: website.id)).value.payments.isEmpty == false)
        }
        await #expect(throws: LoadProblem.self) { try await client.load(.visitor("nobody", websiteID: "demo-lumen")) }
    }

    /// A server without `compare=elapsed` compares a morning with all of yesterday.
    @Test func comparesOnlyWhatCanBeCompared() throws {
        func report(hours: Double, elapsed: Bool) throws -> Report<Metrics> {
            let range = #""range":{"period":"x","from":0,"to":\#(hours * 3_600_000),"interval":"hour","timezone":"UTC"}"#
            let previous = #""previous":{"visitors":100}"# + (elapsed ? #","previous_range":{"from":-86400000,"to":-50000000}"# : "")
            return try Client.decode(Report<Metrics>.self, Data(#"{"data":{"visitors":10},\#(range),\#(previous)}"#.utf8))
        }
        let morning = Date(timeIntervalSince1970: 10 * 3600), after = Date(timeIntervalSince1970: 24 * 3600)
        #expect(try report(hours: 24, elapsed: false).comparable(at: morning) == nil)
        #expect(try report(hours: 24, elapsed: true).comparable(at: morning)?.visitors == 100)
        #expect(try report(hours: 24, elapsed: false).comparable(at: after)?.visitors == 100)
        // A few hours of a month hardly matter, half a week does.
        #expect(try report(hours: 24 * 30, elapsed: false).comparable(at: Date(timeIntervalSince1970: 29.4 * 86400))?.visitors == 100)
        #expect(try report(hours: 24 * 7, elapsed: false).comparable(at: Date(timeIntervalSince1970: 3 * 86400)) == nil)
    }

    @Test func todayFromLastNightIsYesterday() throws {
        let zone = try #require(TimeZone(identifier: "Asia/Tokyo"))
        let morning = Date(timeIntervalSince1970: 1_790_120_000), lastNight = morning.addingTimeInterval(-14 * 3600)
        for period in [Period.today, .yesterday] {
            let endpoint = Endpoint<Metrics>.overview(Scope(websiteID: "a", period: period))
            #expect(endpoint.isCurrent(morning.addingTimeInterval(-60), at: morning, in: zone))
            #expect(!endpoint.isCurrent(lastNight, at: morning, in: zone))
        }
        #expect(Endpoint<Metrics>.overview(Scope(websiteID: "a", period: .last30Days)).isCurrent(lastNight, at: morning, in: zone))
    }

    /// "This month" from the 31st is last month, and so on.
    @Test(arguments: [
        (Period.weekToDate, "2026-12-20", "2026-12-21", false), (.weekToDate, "2026-12-21", "2026-12-27", true), (.weekToDate, "2026-12-31", "2027-01-03", true),
        (.monthToDate, "2026-11-30", "2026-12-01", false), (.monthToDate, "2026-12-01", "2026-12-31", true), (.monthToDate, "2025-12-05", "2026-12-05", false),
        (.yearToDate, "2026-12-31", "2027-01-01", false), (.yearToDate, "2026-01-01", "2026-12-31", true),
    ])
    func periodsBeginAnew(period: Period, then: String, now: String, isCurrent: Bool) throws {
        let (then, now) = (try #require(CalendarDay(then)).date(in: .gmt), try #require(CalendarDay(now)).date(in: .gmt))
        #expect(Endpoint<Metrics>.overview(Scope(websiteID: "a", period: period)).isCurrent(then, at: now, in: .gmt) == isCurrent)
    }

    /// The overview has its currency among the figures.
    @Test func findsTheCurrency() throws {
        #expect(try Client.decode(Report<Metrics>.self, Data(#"{"data":{"visitors":1,"currency":"EUR"}}"#.utf8)).currency == "EUR")
        #expect(try Client.decode(Report<Rows<Point>>.self, Data(#"{"data":[],"currency":"JPY"}"#.utf8)).currency == "JPY")
    }
}
