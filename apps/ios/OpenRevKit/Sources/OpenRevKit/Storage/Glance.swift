import Foundation

/// A website's day in a few figures: what widgets show and Siri says.
public struct Glance: Codable, Hashable, Sendable {
    /// What a day had added up to by an hour.
    public struct Sample: Codable, Hashable, Sendable, Identifiable {
        public let hour: Double
        public let value: Double
        public var id: Double { hour }

        public init(hour: Double, value: Double) {
            self.hour = hour
            self.value = value
        }
    }

    public struct Source: Codable, Hashable, Sendable, Identifiable {
        /// Empty for people who came directly.
        public let name: String
        public let visitors: Int
        public var id: String { name }

        public init(name: String, visitors: Int) {
            self.name = name
            self.visitors = visitors
        }
    }

    public var date: Date
    /// The amounts' currency. It can change on the server.
    public var currency: String?
    public var visitors: Int
    public var visitorsBefore: Int?
    /// Nil for people who can't see revenue, like everything about money.
    public var revenue: Double?
    public var revenueBefore: Double?
    public var conversionRate: Double?
    public var revenuePerVisitor: Double?
    public var online: Int?
    public var visitorsToday: [Sample]
    public var visitorsYesterday: [Sample]
    public var revenueToday: [Sample]
    public var revenueYesterday: [Sample]
    public var sources: [Source]

    public init(
        date: Date, currency: String? = nil, visitors: Int, visitorsBefore: Int? = nil, revenue: Double? = nil, revenueBefore: Double? = nil, conversionRate: Double? = nil,
        revenuePerVisitor: Double? = nil, online: Int? = nil, visitorsToday: [Sample] = [], visitorsYesterday: [Sample] = [], revenueToday: [Sample] = [],
        revenueYesterday: [Sample] = [], sources: [Source] = []
    ) {
        self.date = date
        self.currency = currency
        self.visitors = visitors
        self.visitorsBefore = visitorsBefore
        self.revenue = revenue
        self.revenueBefore = revenueBefore
        self.conversionRate = conversionRate
        self.revenuePerVisitor = revenuePerVisitor
        self.online = online
        self.visitorsToday = visitorsToday
        self.visitorsYesterday = visitorsYesterday
        self.revenueToday = revenueToday
        self.revenueYesterday = revenueYesterday
        self.sources = sources
    }

    /// Yesterday's figures must not be shown as today's.
    public func isToday(at now: Date, in timeZone: TimeZone) -> Bool { CalendarDay(date, in: timeZone) == CalendarDay(now, in: timeZone) }

    /// How many hours a chart of these days needs: 25 when the clocks go back.
    public static func hours(_ days: [Sample]...) -> Double { max(24, days.joined().map(\.hour).max() ?? 24) }

    /// Adds up hourly points. The last one ends now, not at the full hour.
    public static func samples(_ points: [Point], until now: Date, _ value: (Point) -> Double?) -> [Sample] {
        guard let start = points.first?.start else { return [] }
        var sum = 0.0
        var samples = [Sample(hour: 0, value: 0)]
        for (index, point) in points.enumerated() where point.start <= now {
            sum += value(point) ?? 0
            let end = index + 1 < points.count ? points[index + 1].start : point.start.addingTimeInterval(3600)
            samples.append(Sample(hour: min(end, now).timeIntervalSince(start) / 3600, value: sum))
        }
        return samples
    }

    /// Reads today's figures. Only the totals must come: a widget without its chart still says how the day goes.
    ///
    /// The totals matter most. Everything else gets `patience` seconds, so that one slow report doesn't leave nothing to show.
    public static func load(_ client: Client, websiteID: String?, now: Date = .now, patience: Double = 8) async throws -> Glance {
        let reads = Reads(websiteID)
        async let overview = client.load(reads.overview)
        async let today = soon(patience) { try await client.load(reads.today) }
        async let yesterday = soon(patience) { try await client.load(reads.yesterday) }
        async let live = soon(patience) { try await client.load(.realtime(websiteID: websiteID)).value.visitors }
        async let sources = soon(patience) { try await client.load(reads.sources) }
        return try await Glance(overview, today: today, yesterday: yesterday, sources: sources, online: live, now: now)
    }

    /// What the app has shown already, without asking the server.
    public static func saved(_ client: Client, websiteID: String?) async -> Glance? {
        let reads = Reads(websiteID)
        guard let overview = await client.saved(reads.overview) else { return nil }
        return Glance(
            overview, today: await client.saved(reads.today), yesterday: await client.saved(reads.yesterday), sources: await client.saved(reads.sources), online: nil,
            now: overview.date)
    }

    /// The same reads as the app's first screen, so its answers can be used.
    private struct Reads: Sendable {
        let overview: Endpoint<Metrics>
        let today, yesterday: Endpoint<Rows<Point>>
        let sources: Endpoint<Rows<BreakdownRow>>

        init(_ websiteID: String?) {
            let scope = Scope(websiteID: websiteID, period: .today)
            overview = .overview(scope)
            today = .timeseries(scope, by: .hour)
            yesterday = .timeseries(Scope(websiteID: websiteID, period: .yesterday), by: .hour)
            sources = .breakdown(.source, scope, limit: 6)
        }
    }

    private init(
        _ overview: Loaded<Metrics>, today: Loaded<Rows<Point>>?, yesterday: Loaded<Rows<Point>>?, sources: Loaded<Rows<BreakdownRow>>?, online: Int?, now: Date
    ) {
        let totals = overview.value
        let seesRevenue = totals.revenue != nil
        let before = overview.report.comparable(at: now)
        let (points, pointsBefore) = (today?.value.items ?? [], yesterday?.value.items ?? [])
        self.init(
            date: now, currency: overview.report.currency, visitors: totals.visitors, visitorsBefore: before?.visitors, revenue: totals.revenue,
            revenueBefore: seesRevenue ? before?.revenue : nil, conversionRate: totals.conversionRate, revenuePerVisitor: totals.revenuePerVisitor, online: online,
            visitorsToday: Self.samples(points, until: now) { Double($0.visitors) },
            visitorsYesterday: Self.samples(pointsBefore, until: .distantFuture) { Double($0.visitors) },
            revenueToday: seesRevenue ? Self.samples(points, until: now, \.revenue) : [],
            revenueYesterday: seesRevenue ? Self.samples(pointsBefore, until: .distantFuture, \.revenue) : [],
            sources: (sources?.value.items ?? []).filter { !$0.isUnattributed }.prefix(3).map { Source(name: $0.value, visitors: $0.visitors) })
    }

    private static func soon<Value: Sendable>(_ seconds: Double, _ work: @escaping @Sendable () async throws -> Value) async -> Value? {
        await withTaskGroup(of: Value?.self) { group in
            group.addTask { try? await work() }
            group.addTask {
                try? await Task.sleep(for: .seconds(seconds))
                return nil
            }
            let first = await group.next() ?? nil
            group.cancelAll()
            return first
        }
    }
}
