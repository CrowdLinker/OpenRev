import Foundation

/// A read of the API, and the type of its answer.
public struct Endpoint<Value: Decodable & Sendable>: Sendable, Hashable {
    public let path: String
    public let query: [URLQueryItem]

    init(_ path: String, _ query: [URLQueryItem] = []) {
        self.path = path
        self.query = query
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

    /// Posts that mention the website, and what they brought.
    public static func social(_ scope: Scope, platform: SocialPost.Platform? = nil) -> Endpoint where Value == SocialReport {
        .init("analytics/social", scope.unfiltered.parameters + item("platform", platform?.rawValue))
    }

    /// A name as one part of a path.
    private static func segment(_ name: String) -> String {
        name.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-_."))) ?? name
    }
}
