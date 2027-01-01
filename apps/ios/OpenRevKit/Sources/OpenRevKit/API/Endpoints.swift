import Foundation

/// A read of the API, and the type of its answer.
public struct Endpoint<Value: Decodable & Sendable>: Sendable, Hashable {
    public let path: String
    public let query: [URLQueryItem]
    /// Whether the answer is kept on the device. Nothing of recordings, heatmaps and sections of the server's own is.
    public let isKept: Bool

    init(_ path: String, _ query: [URLQueryItem] = [], isKept: Bool = true) {
        self.path = path
        self.query = query
        self.isKept = isKept
    }
}

extension Endpoint {
    /// Whether an answer from `date` is still about the days it was asked for. "Today" from last night is yesterday, and
    /// "this month" from the 31st is last month.
    public func isCurrent(_ date: Date, at now: Date = .now, in timeZone: TimeZone) -> Bool {
        let (then, today) = (CalendarDay(date, in: timeZone), CalendarDay(now, in: timeZone))
        switch query.first(where: { $0.name == "period" })?.value {
        case "today", "yesterday": return then == today
        case "wtd": return then.monday == today.monday
        case "mtd": return (then.year, then.month) == (today.year, today.month)
        case "ytd": return then.year == today.year
        default: return true
        }
    }
}

public enum BreakdownSort: String, Sendable, Hashable, CaseIterable {
    case visitors, revenue
    case conversionRate = "conversion_rate"
}

public enum KeywordSort: String, Sendable, Hashable, CaseIterable { case clicks, impressions, revenue }

public enum AIPageSort: String, Sendable, Hashable, CaseIterable { case reads, visitors, revenue }

public enum AcquisitionGroup: String, Sendable, Hashable, CaseIterable, Identifiable {
    case channel, source
    case campaign = "utm_campaign"
    case country
    public var id: String { rawValue }

    public var dimension: ReportDimension {
        switch self {
        case .channel: .channel
        case .source: .source
        case .campaign: .campaign
        case .country: .country
        }
    }
}

private func item(_ name: String, _ value: String?) -> [URLQueryItem] { value.map { [URLQueryItem(name: name, value: $0)] } ?? [] }

extension Endpoint {
    public static func websites() -> Endpoint where Value == Rows<Website> { .init("websites") }

    /// Totals, and those of the period before. A period that isn't over is compared with the same part of the last one.
    public static func overview(_ scope: Scope) -> Endpoint where Value == Metrics {
        .init("analytics/overview", scope.parameters + item("compare", "elapsed"))
    }

    public static func timeseries(_ scope: Scope, by granularity: Granularity? = nil) -> Endpoint where Value == Rows<Point> {
        .init("analytics/timeseries", scope.parameters + item("interval", granularity?.rawValue))
    }

    public static func breakdown(_ dimension: ReportDimension, _ scope: Scope, sort: BreakdownSort = .visitors, limit: Int = 100) -> Endpoint
    where Value == Rows<BreakdownRow> {
        .init("analytics/breakdowns/\(dimension.rawValue)", scope.parameters + item("sort", sort.rawValue) + item("limit", String(limit)))
    }

    public static func mrr(_ scope: Scope, by granularity: Granularity? = nil) -> Endpoint where Value == MRRReport {
        .init("analytics/mrr", scope.parameters + item("interval", granularity?.rawValue))
    }

    public static func mrrBreakdown(_ scope: Scope, by group: AcquisitionGroup) -> Endpoint where Value == Rows<MRRGroupRow> {
        .init("analytics/mrr/breakdown", scope.parameters + item("group", group.rawValue))
    }

    public static func lifetimeValue(_ scope: Scope, by group: AcquisitionGroup) -> Endpoint where Value == Rows<LifetimeValueRow> {
        .init("ltv", scope.parameters + item("group", group.rawValue))
    }

    public static func funnels(websiteID: String?) -> Endpoint where Value == Rows<Funnel> {
        .init("funnels", item("websiteId", websiteID))
    }

    public static func funnel(_ id: String, _ scope: Scope) -> Endpoint where Value == Rows<FunnelResult> {
        .init("funnels/\(segment(id))", scope.parameters)
    }

    public static func visitors(
        _ scope: Scope, search: String = "", customersOnly: Bool = false, goal: String? = nil, limit: Int = 50, offset: Int = 0
    ) -> Endpoint where Value == Rows<Visitor> {
        let search = search.trimmingCharacters(in: .whitespacesAndNewlines)
        return .init(
            "visitors",
            scope.parameters + item("search", search.isEmpty ? nil : search) + item("customers", customersOnly ? "1" : nil) + item("goal", goal)
                + item("limit", String(limit)) + item("offset", offset > 0 ? String(offset) : nil))
    }

    public static func visitor(_ id: String, websiteID: String?) -> Endpoint where Value == VisitorProfile {
        .init("visitors/\(segment(id))", item("websiteId", websiteID))
    }

    public static func payments(_ scope: Scope, limit: Int = 50, offset: Int = 0) -> Endpoint where Value == Rows<Payment> {
        .init("payments", scope.parameters + item("limit", String(limit)) + item("offset", offset > 0 ? String(offset) : nil))
    }

    public static func realtime(websiteID: String?) -> Endpoint where Value == Realtime {
        .init("analytics/realtime", item("websiteId", websiteID))
    }

    // MARK: Reports without filters

    /// The notes on the chart. Older servers only have them in the dashboard, and answer 404.
    public static func notes(_ scope: Scope) -> Endpoint where Value == Rows<Note> { .init("notes", scope.unfiltered.parameters) }

    /// What was sent with a goal. Older servers only have it in the dashboard, and answer 404.
    public static func goalProperties(_ goal: String, _ scope: Scope) -> Endpoint where Value == Rows<GoalProperty> {
        .init("goals/\(segment(goal))/properties", scope.parameters)
    }

    /// Searches on Google that brought people, for websites connected to Search Console.
    public static func searchKeywords(_ scope: Scope, sort: KeywordSort = .clicks, limit: Int = 50) -> Endpoint where Value == Rows<Keyword> {
        .init("analytics/search-keywords", scope.unfiltered.parameters + item("sort", sort.rawValue) + item("limit", String(limit)))
    }

    /// Requests of AI crawlers and search engines, for websites whose server reports them.
    public static func crawlers(_ scope: Scope, category: CrawlerCategory? = nil) -> Endpoint where Value == CrawlerReport {
        .init("analytics/crawlers", scope.unfiltered.parameters + item("category", category?.rawValue))
    }

    /// The same, for the pages that AI reads and sends people to. `unvisited`: only those nobody came to.
    public static func aiPages(_ scope: Scope, sort: AIPageSort = .reads, unvisited: Bool = false, limit: Int = 50) -> Endpoint where Value == CrawlerReport {
        .init(
            "analytics/crawlers",
            scope.unfiltered.parameters + item("page_sort", sort.rawValue) + item("unvisited", unvisited ? "1" : nil) + item("limit", String(limit)))
    }

    /// Posts that mention the website, and what they brought.
    public static func social(_ scope: Scope, platform: SocialPost.Platform? = nil) -> Endpoint where Value == SocialReport {
        .init("analytics/social", scope.unfiltered.parameters + item("platform", platform?.rawValue))
    }

    // MARK: Reports of newer servers. Older ones answer 404.

    /// What's wrong with the website now. No period: it's about today.
    public static func health(websiteID: String?) -> Endpoint where Value == HealthReport { .init("analytics/health", item("websiteId", websiteID)) }

    public static func speed(_ scope: Scope, device: SpeedReport.Device? = nil) -> Endpoint where Value == SpeedReport {
        .init("analytics/speed", scope.unfiltered.parameters + item("device", device?.rawValue))
    }

    public static func timing(_ scope: Scope) -> Endpoint where Value == TimingReport { .init("analytics/timing", scope.parameters) }

    public static func profit(_ scope: Scope, by group: MoneyGroup = .channel, limit: Int = 50) -> Endpoint where Value == ProfitReport {
        .init("analytics/profit", scope.parameters + item("group", group.rawValue) + item("limit", String(limit)))
    }

    /// The period says when customers paid first. They're followed up to today.
    public static func retention(_ scope: Scope, by group: MoneyGroup = .channel) -> Endpoint where Value == RetentionReport {
        .init("analytics/retention", scope.parameters + item("group", group.rawValue))
    }

    public static func failedPayments(_ scope: Scope, by group: MoneyGroup = .channel) -> Endpoint where Value == FailedPaymentsReport {
        .init("analytics/failed-payments", scope.parameters + item("group", group.rawValue))
    }

    /// How much of the revenue has a source. Filters pick visits, so with one everything would have one.
    public static func traced(_ scope: Scope) -> Endpoint where Value == TracedReport { .init("analytics/traced", scope.unfiltered.parameters) }

    public static func installs(_ scope: Scope, by group: InstallGroup = .campaign) -> Endpoint where Value == InstallReport {
        .init("analytics/installs", scope.unfiltered.parameters + item("group", group.rawValue))
    }

    public static func noteEffect(_ id: String, websiteID: String?) -> Endpoint where Value == NoteEffect {
        .init("notes/\(segment(id))/effect", item("websiteId", websiteID))
    }

    public static func forms(websiteID: String?) -> Endpoint where Value == Rows<FormSummary> { .init("forms", item("websiteId", websiteID)) }

    public static func formResults(_ id: String, _ scope: Scope) -> Endpoint where Value == FormResults {
        .init("forms/\(segment(id))/results", scope.unfiltered.parameters)
    }

    /// What single visitors answered, the newest first. `before` is the `next` of the page before it.
    public static func formAnswers(_ id: String, websiteID: String?, writtenOnly: Bool = false, before: String? = nil) -> Endpoint where Value == Rows<FormResponse> {
        .init("forms/\(segment(id))/answers", item("websiteId", websiteID) + item("written", writtenOnly ? "1" : nil) + item("before", before))
    }

    public static func tests(websiteID: String?) -> Endpoint where Value == Rows<SiteTest> { .init("tests", item("websiteId", websiteID)) }

    public static func test(_ key: String, websiteID: String?) -> Endpoint where Value == TestDetail { .init("tests/\(segment(key))", item("websiteId", websiteID)) }

    /// The sections this server brings along, for this person. Most have none.
    public static func sections(websiteID: String?) -> Endpoint where Value == Rows<ServerSection> { .init("sections", item("websiteId", websiteID), isKept: false) }

    public static func sectionPage(_ path: SectionPath, websiteID: String?) -> Endpoint where Value == SectionPage {
        .init(path.apiPath, item("websiteId", websiteID), isKept: false)
    }

    /// Recorded visits, the newest first. One visitor's are all of theirs, whenever they were.
    public static func recordings(_ scope: Scope, show: RecordingShow = .all, device: VisitDevice? = nil, visitor: String? = nil, limit: Int = 50, offset: Int = 0) -> Endpoint
    where Value == Rows<Recording> {
        .init(
            "recordings",
            scope.unfiltered.parameters + item("show", show == .all ? nil : show.rawValue) + item("device", device?.rawValue) + item("visitor", visitor)
                + item("limit", String(limit)) + item("offset", offset == 0 ? nil : String(offset)), isKept: false)
    }

    /// The pages whose clicks and scrolling were measured, with the page views of all devices.
    public static func heatmapPages(_ scope: Scope) -> Endpoint where Value == HeatmapPages {
        .init("heatmaps", scope.unfiltered.parameters, isKept: false)
    }

    /// What the player needs. It's given on as the server sent it.
    static func recording(_ id: String, websiteID: String?) -> Endpoint where Value == WatchedRecording {
        .init("recordings/\(segment(id))", item("websiteId", websiteID), isKept: false)
    }

    /// By the page's id, or by its path when the server sent none. Never by both.
    static func heatmap(_ page: HeatmapPages.Page, device: VisitDevice?, _ scope: Scope) -> Endpoint where Value == WatchedHeatmap {
        .init("heatmaps/page", scope.unfiltered.parameters + item("page", page.key) + item("path", page.key == nil ? page.path : nil) + item("device", device?.rawValue), isKept: false)
    }

    /// A name as one part of a path.
    static func segment(_ name: String) -> String {
        name.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-_."))) ?? name
    }
}

/// Something the app changes on the server. Each is asked about first: that a test stops, that a flag goes on or off, and
/// the buttons on pages that a server brings along, if it says so.
public struct Change: Sendable, Hashable {
    enum Value: Encodable, Sendable, Hashable {
        case flag(Bool), number(Int64), text(String)
        func encode(to encoder: Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .flag(let value): try container.encode(value)
            case .number(let value): try container.encode(value)
            case .text(let value): try container.encode(value)
            }
        }
    }

    let method: String
    let path: String
    let query: [URLQueryItem]
    let body: [String: Value]?

    /// Ends a running test for good, without a result. A test that's over stays as it is.
    public static func stop(_ test: SiteTest, websiteID: String?) -> Change {
        Change(method: "POST", path: "tests/\(Endpoint<SiteTest>.segment(test.key))/stop", query: item("websiteId", websiteID), body: nil)
    }

    /// The server refuses when somebody changed the flag since it was read here.
    public static func turn(_ flag: SiteTest, on: Bool, websiteID: String?) -> Change {
        var body: [String: Value] = ["on": .flag(on)]
        if let version = flag.version { body["updated_at"] = .number(version) }
        return Change(method: "PATCH", path: "tests/\(Endpoint<SiteTest>.segment(flag.key))", query: item("websiteId", websiteID), body: body)
    }

    /// A button on a page that the server brings along, with what somebody filled in.
    public static func press(_ action: SectionAction, filledIn: [String: String], websiteID: String?) -> Change {
        Change(
            method: "POST", path: action.to.apiPath, query: item("websiteId", websiteID),
            body: action.send.merging(filledIn) { _, filled in filled }.mapValues { .text($0) })
    }
}
