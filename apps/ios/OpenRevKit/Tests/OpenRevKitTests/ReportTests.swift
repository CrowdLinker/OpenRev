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
}
