import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// An OpenRev that lives in the app: for people who want to look around before they have a server, and for App Review.
/// It answers the same requests as a real one, from made-up visits, without any network.
public actor DemoTransport: Transport {
    public static let shared = DemoTransport()
    public static let address = ServerAddress(scheme: "https", host: "demo.example", port: nil, path: "")!
    public static let token = "ort_" + String(repeating: "0", count: 48)

    public static let websites = DemoCatalog.all.map { Website(id: $0.id, domain: $0.domain, name: $0.name, timeZone: $0.timeZone, currency: $0.currency) }

    private var worlds: [String: DemoWorld] = [:]
    /// Tests that were stopped and flags that were turned on or off, by website.
    private var changes: [String: DemoChanges] = [:]
    /// Recordings and heatmaps, by website. They stay with the visits they were given first.
    private var watching: [String: DemoWatching] = [:]
    private let clock: @Sendable () -> Date
    /// The day the visits lead up to, when it isn't the current one.
    private let writtenAt: Date?

    public init(clock: @escaping @Sendable () -> Date = { .now }, writtenAt: Date? = nil) {
        self.clock = clock
        self.writtenAt = writtenAt
    }

    private func world(_ catalog: DemoCatalog, now: Date) -> DemoWorld {
        if let world = worlds[catalog.id], writtenAt != nil || world.horizon > DemoWorld.milliseconds(now) { return world }
        let world = DemoWorld(catalog, now: writtenAt ?? now)
        worlds[catalog.id] = world
        return world
    }

    public func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        try Task.checkCancellation()
        let url = request.url ?? Self.address.url
        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        let query = Dictionary(items.compactMap { item in item.value.map { (item.name, $0) } }) { a, _ in a }
        let path = url.path().split(separator: "/").map(String.init)
        if let file = DemoWatching.file(Array(path.dropFirst(2)), website: query["websiteId"]) {
            return (file, HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/octet-stream"])!)
        }
        let (status, body) = answer(path, query, request.httpMethod ?? "GET", request.httpBody)
        let data = try JSONSerialization.data(withJSONObject: body)
        return (data, HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!)
    }

    private func answer(_ path: [String], _ query: [String: String], _ method: String, _ body: Data?) -> (Int, [String: Any]) {
        if path == ["api", "health"] { return (200, ["ok": true, "version": ServerVersion.oldestSupported.description, "platform": "demo"]) }
        guard path.starts(with: ["api", "v1"]) else { return (404, ["error": "Not found"]) }
        func problem(_ code: Int, _ message: String) -> (Int, [String: Any]) { (code, ["status": "error", "error": ["code": code, "message": message]]) }
        let path = Array(path.dropFirst(2))

        if path == ["websites"] {
            let websites = DemoCatalog.all.map { ["id": $0.id, "domain": $0.domain, "name": $0.name, "timezone": $0.timeZone.identifier, "currency": $0.currency] }
            return (200, ["status": "success", "data": websites])
        }
        guard let catalog = DemoCatalog.all.first(where: { $0.id == query["websiteId"] }) else { return problem(404, "Website not found") }
        let date = clock()
        let now = DemoWorld.milliseconds(date)
        let reports = DemoReports(world: world(catalog, now: date), now: now, query: query)
        let range = reports.range
        func ok(_ data: Any, _ extra: [String: Any] = [:]) -> (Int, [String: Any]) {
            let about: [String: Any] = [
                "status": "success", "data": data, "currency": catalog.currency,
                "range": [
                    "period": range.period, "from": range.from, "to": range.to,
                    "fromDate": CalendarDay(Date(timeIntervalSince1970: Double(range.from) / 1000), in: catalog.timeZone).description,
                    "toDate": CalendarDay(Date(timeIntervalSince1970: Double(range.to - 1) / 1000), in: catalog.timeZone).description,
                    "interval": range.interval.rawValue, "timezone": catalog.timeZone.identifier,
                ] as [String: Any],
            ]
            return (200, about.merging(extra) { _, b in b })
        }
        // An answer with its rows in `data`, and the totals next to it.
        func whole(_ report: [String: Any]) -> (Int, [String: Any]) { ok(report["data"] ?? [Any](), report) }
        let limit = min(1000, max(1, query["limit"].flatMap(Int.init) ?? 50))
        let offset = max(0, query["offset"].flatMap(Int.init) ?? 0)
        let group = query["group"].flatMap(ReportDimension.init) ?? .channel

        if path.first == "tests" {
            let key = path.dropFirst().first?.removingPercentEncoding
            var tests: DemoTests { DemoTests(catalog: catalog, now: now, changes: changes[catalog.id] ?? DemoChanges()) }
            guard let key else { return ok(tests.list(), ["can_change": true]) }
            guard let detail = tests.detail(key), let test = detail["test"] as? [String: Any], let name = test["key"] as? String else { return problem(404, "Test not found") }
            switch (method, path.dropFirst(2).first) {
            case ("GET", nil): return ok(detail, ["can_change": true])
            case ("POST", "stop"):
                guard test["kind"] as? String == "test", test["status"] as? String != "draft" else { return problem(409, "Only a test that runs can be stopped") }
                if test["status"] as? String == "live" { changes[catalog.id, default: DemoChanges()].stopped[name] = now }
            case ("PATCH", nil):
                guard test["kind"] as? String == "flag" else { return problem(409, "Only a flag can be turned on and off") }
                struct Turn: Decodable { let on: Bool }
                guard let isOn = body.flatMap({ try? JSONDecoder().decode(Turn.self, from: $0) })?.on else { return problem(400, "Nothing to change") }
                changes[catalog.id, default: DemoChanges()].flags[name] = isOn
            default: return problem(404, "Not found")
            }
            return ok(tests.detail(name)?["test"] ?? [:], ["can_change": true])
        }
        // Everything else can only be read.
        guard method == "GET" else { return problem(404, "Not found") }

        if path.first == "recordings" || path.first == "heatmaps" {
            let watching = self.watching[catalog.id] ?? DemoWatching(reports)
            self.watching[catalog.id] = watching
            guard let answer = watching.answer(Array(path), query, in: range) else { return problem(404, "Not found") }
            return ok(answer.data, answer.extra)
        }

        switch (path.first ?? "", path.dropFirst().first, path.count) {
        case ("analytics", "overview", 2):
            let before = (from: range.from - range.length, to: range.from)
            guard query["compare"] == "elapsed" else {
                return ok(reports.overview(from: range.from, to: range.to), ["previous": reports.overview(from: before.from, to: before.to)])
            }
            let to = before.from + min(range.to, max(now, range.from)) - range.from
            return ok(
                reports.overview(from: range.from, to: range.to),
                ["previous": reports.overview(from: before.from, to: to), "previous_range": ["from": before.from, "to": to]])
        case ("analytics", "timeseries", 2): return ok(reports.timeseries())
        case ("analytics", "realtime", 2): return ok(reports.realtime())
        case ("analytics", "mrr", 2): return ok(reports.mrr())
        case ("analytics", "mrr", 3): return ok(reports.mrrBreakdown(group))
        case ("analytics", "breakdowns", 3):
            guard let dimension = ReportDimension(rawValue: path[2]) else { return problem(404, "Unknown breakdown") }
            return ok(reports.breakdown(dimension, sort: query["sort"] ?? "visitors", limit: limit))
        case ("analytics", "search-keywords", 2): return ok(reports.searchKeywords(sort: query["sort"] ?? "clicks", limit: limit))
        case ("analytics", "crawlers", 2):
            var report = reports.crawlers(category: query["category"])
            report["ai_pages"] = reports.aiPages(sort: query["page_sort"] ?? "reads", unvisited: query["unvisited"] == "1", limit: min(limit, 500))
            return ok(report)
        case ("analytics", "health", 2): return ok(reports.health())
        case ("analytics", "speed", 2): return ok(reports.speed(device: query["device"]))
        case ("analytics", "timing", 2): return ok(reports.timing())
        case ("analytics", "profit", 2): return whole(reports.profit(group, limit: limit))
        case ("analytics", "retention", 2): return whole(reports.retention(group, limit: limit))
        case ("analytics", "traced", 2): return ok(reports.traced())
        case ("analytics", "failed-payments", 2): return whole(reports.failedPayments(group))
        case ("analytics", "installs", 2): return ok(reports.installs(query["group"] ?? "campaign"))
        case ("analytics", "social", 2): return ok(reports.social(platform: query["platform"], limit: min(500, query["limit"] == nil ? 100 : limit)))
        case ("notes", nil, 1): return ok(reports.notes())
        case ("notes", let id?, 3) where path[2] == "effect": return reports.noteEffect(id).map { ok($0) } ?? problem(404, "Note not found")
        case ("forms", nil, 1): return ok(reports.formList())
        case ("forms", let id?, 3) where path[2] == "results": return reports.formResults(id).map { ok($0) } ?? problem(404, "Form not found")
        case ("forms", let id?, 3) where path[2] == "answers":
            guard let page = reports.formAnswers(id, writtenOnly: query["written"] == "1", before: query["before"], limit: min(limit, 50)) else { return problem(404, "Form not found") }
            return ok(page.data, ["next": page.next ?? NSNull()])
        case ("goals", let goal?, 3) where path[2] == "properties": return ok(reports.goalProperties(goal.removingPercentEncoding ?? goal))
        case ("ltv", nil, 1): return ok(reports.lifetimeValue(group))
        case ("payments", nil, 1): return ok(reports.payments(limit: min(limit, 200), offset: offset))
        case ("visitors", nil, 1):
            return ok(
                reports.visitors(
                    search: query["search"] ?? "", customersOnly: query["customers"] == "1", goal: query["goal"], limit: min(limit, 200), offset: offset))
        case ("visitors", let id?, 2): return reports.profile(id).map { ok($0) } ?? problem(404, "Visitor not found")
        case ("funnels", nil, 1): return ok(catalog.funnels.map { ["id": $0.id, "name": $0.name, "steps": $0.steps.map(DemoReports.json)] })
        case ("funnels", let id?, 2):
            guard let funnel = catalog.funnels.first(where: { $0.id == id }) else { return problem(404, "Funnel not found") }
            return ok(reports.funnel(funnel))
        default: return problem(404, "Not found")
        }
    }
}
