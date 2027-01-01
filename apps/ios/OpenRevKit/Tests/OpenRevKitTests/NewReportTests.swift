import Foundation
import Testing
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
@testable import OpenRevKit

/// The reports that came with OpenRev 0.5 and 0.6, read from the demo.
struct NewReportTests {
    static let now = CalendarDay(year: 2026, month: 12, day: 22).date(in: TimeZone(identifier: "America/New_York")!).addingTimeInterval(15 * 3600)
    /// One for all tests: making up 15 months of visits takes a while.
    static let demo = Client(address: DemoTransport.address, token: DemoTransport.token, transport: DemoTransport(clock: { now }))
    private var client: Client { Self.demo }
    private func scope(_ period: Period = .last30Days, _ website: String = "demo-lumen", _ filters: [Filter] = []) -> Scope {
        Scope(websiteID: website, period: period, filters: filters)
    }

    private func decode<Value: Decodable & Sendable>(_ type: Value.Type, _ json: String) throws -> Report<Value> {
        try Client.decode(Report<Value>.self, Data(#"{"status":"success","data":\#(json)}"#.utf8))
    }

    @Test(arguments: MoneyGroup.sources) func profitAddsUp(group: MoneyGroup) async throws {
        let report = try await client.load(.profit(scope(), by: group, limit: 1000)).value
        #expect(abs(report.rows.reduce(0) { $0 + $1.numbers.profit } - report.totals.profit) < 1)
        #expect(report.rows.reduce(0) { $0 + $1.numbers.newCustomers } == report.totals.newCustomers)
        #expect(report.totals.cost > 0 && report.hasCosts && report.includesCosts)
        #expect(report.rows.first?.numbers.cost ?? 0 > 0, "Rows with costs come first")
        #expect(report.groups == MoneyGroup.sources)
        #expect(Set(report.rows.map(\.id)).count == report.rows.count)
    }

    @Test func profitWithoutCosts() async throws {
        let report = try await client.load(.profit(scope(.last30Days, "demo-lumen", [Filter(.country, ["US"])]))).value
        #expect(!report.includesCosts && report.unmatchedFilters == ["country"] && report.costsLeftOut > 0 && report.totals.cost == 0)
        #expect(report.totals.multiple == nil && report.hasCosts)
    }

    @Test func tracedIsRoundedDown() throws {
        func shown(_ traced: Int, of revenue: Int) throws -> Double? {
            try decode(TracedReport.self, #"{"revenue":\#(revenue),"traced_revenue":\#(traced),"rate":\#(Double(traced) / Double(max(1, revenue))),"reasons":[]}"#).data.total.shown
        }
        #expect(try shown(29, of: 100) == 0.29)
        #expect(try shown(9999, of: 10000) == 0.999)
        #expect(try shown(996, of: 1000) == 0.996)
        #expect(try shown(100, of: 100) == 1)
        #expect(try decode(TracedReport.self, #"{"revenue":0,"traced_revenue":0,"rate":null,"reasons":[]}"#).data.total.shown == nil)
    }

    @Test func customersWhoStay() async throws {
        let report = try await client.load(.retention(scope(.allTime))).value
        #expect(report.total.months.map(\.month) == [1, 2, 3, 6, 12] && report.hasAnswers)
        for month in report.total.months { #expect(month.stillPaying <= month.asked && month.asked + month.notAskedYet <= report.total.subscribers) }
        #expect(report.total.subscribers == report.rows.reduce(0) { $0 + $1.subscribers })
        #expect(report.rows.allSatisfy { $0.months.allSatisfy { ($0.share == nil) == ($0.asked < report.fewestAsked) } })
    }

    @Test func failedPayments() async throws {
        let report = try await client.load(.failedPayments(scope())).value
        #expect(report.total.hasFailures && !report.isEmpty && report.total.openAmount > 0)
        #expect(report.total.billPeople == report.total.billPaidLater + report.total.openPeople)
        #expect(report.total.billPeople == report.rows.reduce(0) { $0 + $1.numbers.billPeople })
        #expect(report.reasons.reduce(0) { $0 + $1.bills } == report.total.billPeople)
        // Shopify doesn't say which ones failed, only what was given back.
        #expect(try await !client.load(.failedPayments(scope(.last30Days, "demo-fable"))).value.total.hasFailures)
    }

    @Test func whenPeopleCome() async throws {
        let report = try await client.load(.timing(scope(.last90Days))).value
        let visits = try #require(report.visits)
        #expect(visits.missing == nil && visits.busiest != nil && visits.highest > 0 && report.purchases?.sales != nil)
        #expect(try await client.load(.timing(scope(.last7Days))).value.visits?.missing == .days)
        let empty = #"{"monday":[],"tuesday":[],"wednesday":[],"thursday":[],"friday":[],"saturday":[],"sunday":[]}"#
        let cookieless = try decode(TimingReport.self, #"{"new":null,"returning":null,"unknown":null,"hours":{"visitors":{"times":\#(empty),"visitors":\#(empty),"total":0},"payments":null}}"#).data
        #expect(cookieless.new == nil && cookieless.visits == nil && cookieless.purchases == nil)
    }

    @Test(arguments: InstallGroup.allCases) func installs(group: InstallGroup) async throws {
        let report = try await client.load(.installs(scope(), by: group)).value
        #expect(report.installs == report.rows.reduce(0) { $0 + $1.installs } && report.unknown > 0)
        #expect(Set(report.rows.map(\.id)).count == report.rows.count)
        #expect(try await client.load(.installs(scope(.last30Days, "demo-fable"), by: group)).value.isEmpty)
    }

    @Test func notes() async throws {
        let notes = try await client.load(.notes(scope(.allTime))).value.items
        let effects = try await notes.asyncMap { try await client.load(.noteEffect($0.id, websiteID: "demo-lumen")).value }
        #expect(effects.map(\.state) == [.ready, .ready, .ready, .tooEarly])
        #expect(effects.last?.lookAgain == "2026-12-26" && effects.last?.visitors == nil)
        let launch = effects[2]
        #expect(launch.weeks == 2 && launch.visitors?.verdict == .more && launch.caveat != nil && launch.customers?.peopleAfter ?? 0 > 0)
        await #expect(throws: LoadProblem.notFound(message: "Note not found")) { try await client.load(.noteEffect("no such", websiteID: "demo-lumen")) }
        let late = try decode(NoteEffect.self, #"{"state":"ready","weeks":1,"new_sales":{"first":"2026-12-01"},"other_notes":[]}"#).data
        #expect(late.newSales?.first == "2026-12-01")
    }

    @Test func health() async throws {
        let calm = try await client.load(.health(websiteID: "demo-lumen")).value
        #expect(!calm.problems.isEmpty && calm.urgent.isEmpty && calm.uptime?.state == .up && calm.uptime?.outages.count == 1 && calm.siteCheck?.outcome == .ok)
        #expect(try await client.load(.health(websiteID: "demo-fable")).value.urgent.count == 1)
        func problem(_ kind: String, _ level: String) -> String { #"{"kind":"\#(kind)","target":"","level":"\#(level)","title":"\#(kind)","text":"","fix":"","started_at":1}"# }
        let down = try decode(HealthReport.self, "{\"problems\":[\(problem("page_error", "high")),\(problem("not_found", "low")),\(problem("offline", "high"))]}").data
        #expect(down.urgent.map(\.kind) == ["offline", "page_error"], "The website being down comes first")
        #expect(down.uptime == nil && down.pageErrors == nil)
    }

    @Test func speed() async throws {
        let all = try await client.load(.speed(scope())).value
        let phones = try await client.load(.speed(scope(), device: .mobile)).value
        #expect(all.isOn && all.timeseries.count == 30 && !all.fixFirst.isEmpty && all.visits?.verdict == .fast)
        #expect(phones.summary.loads < all.summary.loads && phones.summary[.lcp]?.value ?? 0 > all.summary[.lcp]?.value ?? 0)
        for metric in SpeedReport.Metric.allCases {
            let stat = try #require(all.summary[metric])
            #expect(abs(stat.good + stat.needsWork + stat.poor - 1) < 1e-9)
        }
    }

    @Test(arguments: ["demo-lumen", "demo-fable"]) func forms(website: String) async throws {
        for form in try await client.load(.forms(websiteID: website)).value.items {
            let results = try await client.load(.formResults(form.id, scope(.allTime, website))).value
            #expect(results.totals?.responses == form.responses && !results.isEarly && results.questions.count == form.questions)
            for question in results.questions where !question.isText {
                #expect(abs(question.rows.reduce(0) { $0 + $1.share } - 1) < 1e-9 && question.rows.reduce(0) { $0 + ($1.people ?? 0) } == question.people)
            }
            // What people said is told in words, not by its number.
            for question in results.questions {
                for tracked in question.tracked { #expect(question.rows.contains { $0.id == tracked.option && $0.label == question.label(of: tracked.option) && $0.label != tracked.option }) }
            }
            // Read to the end, each answer comes once.
            var ids: [String] = []
            var next: String?
            repeat {
                let page = try await client.load(.formAnswers(form.id, websiteID: website, writtenOnly: true, before: next))
                ids += page.value.items.map(\.id)
                next = page.report.next
            } while next != nil && ids.count < 400
            #expect(Set(ids).count == ids.count)
            #expect(ids.count >= 400 || ids.count == results.questions.reduce(0) { $0 + ($1.written ?? 0) })
        }
    }

    @Test func aiPages() async throws {
        let pages = try #require(try await client.load(.aiPages(scope(), sort: .visitors)).value.aiPages)
        #expect(pages.total == pages.rows.count && pages.rows.map(\.visitors) == pages.rows.map(\.visitors).sorted(by: >))
        #expect(try await client.load(.aiPages(scope(), unvisited: true)).value.aiPages?.rows.allSatisfy { $0.visitors == 0 } == true)
    }

    // MARK: Tests and flags

    @Test func tests() async throws {
        let answer = try await client.load(.tests(websiteID: "demo-lumen"))
        #expect(answer.report.canChange)
        let news = answer.value.items.filter { $0.isNews(at: Self.now) }
        #expect(news.map(\.key) == ["yearly-first"])
        let report = try #require(try await client.load(.test("yearly-first", websiteID: "demo-lumen")).value.report)
        #expect(report.verdict == .new && report.isEarly && report.versions.count == 2 && report.moneyDifference != nil)
        func step(_ key: String) async throws -> TestDetail { try await client.load(.test(key, websiteID: "demo-lumen")).value }
        #expect(try await step("shorter-signup").step == .stop)
        #expect(try await step("new-editor").step == .off)
        #expect(try await step("winter-banner").question?.button == "Turn on")
        #expect(try await step("yearly-first").step == nil)
    }

    /// Whoever looks at a running test must not see who's ahead, whatever a server sends.
    @Test func aRunningTestSaysNothing() async throws {
        let report = try #require(try await client.load(.test("shorter-signup", websiteID: "demo-lumen")).value.report)
        #expect(report.state == .running && report.verdict == nil && report.versions.allSatisfy { $0.conversions == nil && $0.rate == nil } && report.conversions != nil)
        let leaky = try decode(
            TestReport.self,
            #"{"state":"running","answer":"Still running","advice":"","versions":[{"name":"new","visitors":10,"conversions":5,"rate":0.5,"money":10,"money_per_visitor":1}],"difference":{"change":1}}"#
        ).data
        #expect(leaky.versions.first?.visitors == 10 && leaky.versions.first?.conversions == nil && leaky.versions.first?.money == nil && leaky.difference == nil)
    }

    @Test func stopAndTurn() async throws {
        let client = Client(address: DemoTransport.address, token: DemoTransport.token, transport: DemoTransport(clock: { Self.now }))
        func all() async throws -> [String: SiteTest] {
            Dictionary(uniqueKeysWithValues: try await client.load(.tests(websiteID: "demo-lumen")).value.items.map { ($0.key, $0) })
        }
        var tests = try await all()
        let (running, flag, off) = try (#require(tests["shorter-signup"]), #require(tests["new-editor"]), #require(tests["winter-banner"]))
        #expect(flag.isOn && flag.share == 0.25 && !off.isOn)
        for _ in 0..<2 { #expect(try await client.make(.stop(running, websiteID: "demo-lumen")).status == .ended) }
        #expect(try await !client.make(.turn(flag, on: false, websiteID: "demo-lumen")).isOn)
        #expect(try await client.make(.turn(off, on: true, websiteID: "demo-lumen")).isOn)
        tests = try await all()
        #expect(tests["shorter-signup"]?.outcomeCode == .stopped && tests["new-editor"]?.isOn == false && tests["winter-banner"]?.isOn == true)
        #expect(try await client.load(.test("shorter-signup", websiteID: "demo-lumen")).value.report?.state == .stopped)
        await #expect(throws: LoadProblem.server(message: "Only a test that runs can be stopped")) { try await client.make(.stop(flag, websiteID: "demo-lumen")) }
    }

    /// What goes over the wire, and that an old list isn't shown after a change.
    @Test func changeRequests() async throws {
        struct Turn: Decodable, Equatable { let on: Bool, updated_at: Int64 }
        final class Recorder: Transport, @unchecked Sendable {
            var requests: [URLRequest] = []
            func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
                requests.append(request)
                let test = #"{"id":"t1","key":"a b","kind":"flag","name":"A","status":"live","updated_at":1790000000123,"versions":[]}"#
                let list = request.httpMethod == "GET" || request.httpMethod == nil
                return (
                    Data(#"{"status":"success","data":\#(list ? "[\(test)]" : test)}"#.utf8), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
                )
            }
        }
        let recorder = Recorder()
        let client = Client(address: DemoTransport.address, token: DemoTransport.token, transport: recorder)
        let answer = try await client.load(.tests(websiteID: "s1"))
        #expect(!answer.report.canChange, "A server that doesn't say so doesn't allow it")
        let test = try #require(answer.value.items.first)
        _ = try await client.make(.turn(test, on: false, websiteID: "s1"))
        _ = try await client.make(.stop(test, websiteID: nil))
        let (turn, stop) = (recorder.requests[1], recorder.requests[2])
        #expect(turn.httpMethod == "PATCH" && turn.url?.absoluteString.hasSuffix("/api/v1/tests/a%20b?websiteId=s1") == true)
        #expect(try JSONDecoder().decode(Turn.self, from: turn.httpBody ?? Data()) == Turn(on: false, updated_at: 1_790_000_000_123))
        #expect(turn.value(forHTTPHeaderField: "Content-Type") == "application/json")
        #expect(stop.httpMethod == "POST" && stop.url?.absoluteString.hasSuffix("/api/v1/tests/a%20b/stop") == true && stop.httpBody == nil)
    }

    /// A test that shows its winner to everyone can show the original again, and a newer server's steps are left out.
    @Test func questions() throws {
        let asked = #"{"title":"Show the original again","text":"…","button":"Show it"}"#
        func detail(_ kind: String, _ status: String, _ ask: String) throws -> TestDetail {
            try decode(TestDetail.self, #"{"test":{"id":"t","key":"t","kind":"\#(kind)","name":"T","status":"\#(status)","versions":[]},"ask":\#(ask)}"#).data
        }
        let kept = try detail("test", "kept", #"{"stop":\#(asked)}"#)
        #expect(kept.step == .stop && kept.question?.title == "Show the original again")
        #expect(try detail("test", "ended", #"{"again":\#(asked)}"#).step == nil)
        #expect(try detail("test", "live", "{}").step == nil)
        #expect(try detail("flag", "draft", #"{"on":{"title":"Only half a question"}}"#).step == nil)
        let report = try decode(TestReport.self, #"{"state":"decided","answer":"A","advice":"","versions":[],"warnings":["One","Two"]}"#).data
        #expect(report.warnings == ["One", "Two"])
    }

    /// Servers will know outcomes and kinds of things that this version doesn't.
    @Test func newerServers() throws {
        let test = try decode(
            SiteTest.self, #"{"id":"t","key":"t","kind":"test","name":"T","status":"ended","outcome":"Something new","outcome_code":"something","versions":[]}"#
        ).data
        #expect(test.outcomeCode == .other && test.outcome == "Something new" && !test.isNews())
        let tests = try decode(Rows<SiteTest>.self, #"[{"id":"t","key":"t","kind":"holdout","name":"T","status":"live"},{"id":"u","key":"u","kind":"flag","name":"U","status":"live"}]"#).data
        #expect(tests.items.map(\.id) == ["u"] && !tests.isComplete)
    }
}

extension Array {
    fileprivate func asyncMap<T>(_ transform: (Element) async throws -> T) async rethrows -> [T] {
        var result: [T] = []
        for element in self { result.append(try await transform(element)) }
        return result
    }
}
