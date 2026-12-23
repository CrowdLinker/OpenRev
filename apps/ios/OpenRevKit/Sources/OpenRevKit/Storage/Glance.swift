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
    public static func load(_ client: Client, websiteID: String?, now: Date = .now) async throws -> Glance {
        let today = Scope(websiteID: websiteID, period: .today)
        async let overview = client.load(.overview(today))
        async let hours = try? client.load(.timeseries(today, by: .hour)).value.items
        async let hoursBefore = try? client.load(.timeseries(Scope(websiteID: websiteID, period: .yesterday), by: .hour)).value.items
        async let live = try? client.load(.realtime(websiteID: websiteID)).value.visitors
        async let sources = try? client.load(.breakdown(.source, today, limit: 4)).value.items

        let report = try await overview.report
        let (points, pointsBefore) = (await hours ?? [], await hoursBefore ?? [])
        let seesRevenue = report.data.revenue != nil
        let before = report.comparable(at: now)
        return Glance(
            date: now, currency: report.currency, visitors: report.data.visitors, visitorsBefore: before?.visitors, revenue: report.data.revenue,
            revenueBefore: seesRevenue ? before?.revenue : nil, conversionRate: report.data.conversionRate, revenuePerVisitor: report.data.revenuePerVisitor,
            online: await live, visitorsToday: samples(points, until: now) { Double($0.visitors) },
            visitorsYesterday: samples(pointsBefore, until: .distantFuture) { Double($0.visitors) },
            revenueToday: seesRevenue ? samples(points, until: now, \.revenue) : [],
            revenueYesterday: seesRevenue ? samples(pointsBefore, until: .distantFuture, \.revenue) : [],
            sources: (await sources ?? []).filter { !$0.isUnattributed }.prefix(3).map { Source(name: $0.value, visitors: $0.visitors) })
    }
}
