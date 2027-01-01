import Foundation

/// What every report endpoint answers: `data`, and what describes it.
public struct Report<Value: Decodable & Sendable>: Decodable, Sendable {
    public let data: Value
    public let currency: String?
    public let range: RangeInfo?
    /// The overview's metrics for the period before.
    public let previous: Metrics?
    /// What `previous` covers, on servers that can compare a period that isn't over with the same part of the last one.
    public let previousRange: DateInterval?
    /// Where the next page of a list starts, for lists that are read from one item to the next.
    public let next: String?
    /// Whether this key may stop tests and turn flags on and off. Only the answers about tests say so.
    public let canChange: Bool
    /// Whether the website records its visits now. Nil where that isn't the question.
    public let isOn: Bool?
    /// Whether a list goes on. Nil when the server doesn't say.
    public let hasMore: Bool?

    enum CodingKeys: String, CodingKey {
        case data, currency, range, previous, next, on, more
        case previousRange = "previous_range"
        case canChange = "can_change"
    }

    private struct Bounds: Decodable {
        let from: Double
        let to: Double
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        data = Value.self is WholeAnswer.Type ? try Value(from: decoder) : try c.decode(Value.self, forKey: .data)
        // The overview has it among its figures, the other reports next to them.
        currency = c.text(.currency) ?? (try? c.nestedContainer(keyedBy: CodingKeys.self, forKey: .data))?.text(.currency)
        range = try? c.decodeIfPresent(RangeInfo.self, forKey: .range)
        previous = try? c.decodeIfPresent(Metrics.self, forKey: .previous)
        next = c.text(.next)
        canChange = c.flag(.canChange)
        isOn = c.number(.on).map { $0 != 0 }
        hasMore = c.number(.more).map { $0 != 0 }
        if let bounds = try? c.decodeIfPresent(Bounds.self, forKey: .previousRange), bounds.to >= bounds.from {
            previousRange = DateInterval(
                start: Date(timeIntervalSince1970: bounds.from / 1000), end: Date(timeIntervalSince1970: bounds.to / 1000))
        } else {
            previousRange = nil
        }
    }
}

/// Reports with their rows in `data`, and their totals next to it.
protocol WholeAnswer: Decodable {}

extension Report {
    /// The period before, when a change from it means something. Servers without `compare=elapsed` put a morning next to
    /// all of yesterday, which looks like a collapse on every normal day.
    public func comparable(at now: Date = .now) -> Metrics? {
        guard previousRange == nil, let range, range.to > now, range.to > range.from else { return previous }
        let length = range.to.timeIntervalSince(range.from)
        return length < 26 * 3600 || range.to.timeIntervalSince(now) / length > 0.15 ? nil : previous
    }
}

/// A list whose unreadable items are skipped.
public struct Rows<Element: Decodable & Sendable>: Decodable, Sendable {
    public let items: [Element]
    /// Nothing was skipped: what isn't in the list isn't on the server.
    public let isComplete: Bool
    public init(from decoder: Decoder) throws {
        let all = try decoder.singleValueContainer().decode([Lossy<Element>].self)
        items = all.compactMap(\.value)
        isComplete = items.count == all.count
    }
}

public enum Granularity: String, Codable, Sendable, CaseIterable, Identifiable {
    case hour, day, week, month
    public var id: String { rawValue }
}

public struct RangeInfo: Decodable, Sendable, Hashable {
    public let period: String
    public let from: Date
    /// Exclusive.
    public let to: Date
    public let fromDate: String
    public let toDate: String
    public let interval: Granularity
    public let timeZone: TimeZone
    /// Visitors are counted from daily totals, so they're about right. Other numbers are exact.
    public let isEstimated: Bool
    /// The report only covers visits from this day on ("2026-10-01"), because the server keeps only daily totals of the days before.
    public let limitedFrom: String?

    enum CodingKeys: String, CodingKey {
        case period, from, to, fromDate, toDate, interval, timezone, limitedFrom
        case isEstimated = "estimated"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        period = c.text(.period) ?? ""
        from = c.date(.from) ?? .distantPast
        to = c.date(.to) ?? .distantFuture
        fromDate = c.text(.fromDate) ?? ""
        toDate = c.text(.toDate) ?? ""
        interval = c.text(.interval).flatMap(Granularity.init) ?? .day
        timeZone = c.text(.timezone).flatMap(TimeZone.init(identifier:)) ?? .gmt
        isEstimated = (try? c.decodeIfPresent(Bool.self, forKey: .isEstimated)) ?? false
        limitedFrom = c.text(.limitedFrom)
    }
}

public struct Website: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let domain: String
    public let name: String
    public let timeZone: TimeZone
    public let currency: String
    public let createdAt: Date?

    enum CodingKeys: String, CodingKey {
        case id, domain, name, timezone, currency
        case createdAt = "created_at"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        domain = c.text(.domain) ?? ""
        name = c.text(.name) ?? domain
        timeZone = c.text(.timezone).flatMap(TimeZone.init(identifier:)) ?? .gmt
        currency = c.text(.currency) ?? "USD"
        createdAt = c.date(.createdAt)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(domain, forKey: .domain)
        try c.encode(name, forKey: .name)
        try c.encode(timeZone.identifier, forKey: .timezone)
        try c.encode(currency, forKey: .currency)
        try c.encodeIfPresent(createdAt.map { $0.timeIntervalSince1970 * 1000 }, forKey: .createdAt)
    }

    public init(id: String, domain: String, name: String, timeZone: TimeZone, currency: String, createdAt: Date? = nil) {
        self.id = id
        self.domain = domain
        self.name = name
        self.timeZone = timeZone
        self.currency = currency
        self.createdAt = createdAt
    }
}

/// The totals of a period. Amounts are in the currency's minor unit (cents), like everywhere in the API.
///
/// Everything about money is optional: a server leaves it out for people who can't see revenue, and the app shows no
/// trace of it then, instead of zeros.
public struct Metrics: Decodable, Sendable, Hashable {
    public let visitors: Int
    public let newVisitors: Int
    public let sessions: Int
    public let pageviews: Int
    public let bounceRate: Double
    /// Seconds.
    public let sessionDuration: Double
    public let revenue: Double?
    public let refunds: Double?
    public let newRevenue: Double?
    public let renewalRevenue: Double?
    public let payments: Int?
    public let customers: Int?
    public let conversionRate: Double?
    public let revenuePerVisitor: Double?
    public let kpi: KPI?

    /// The website's "#1 KPI" goal.
    public struct KPI: Decodable, Sendable, Hashable {
        public let goal: String
        public let conversions: Int
        /// The share of visitors who did it.
        public let conversionRate: Double

        enum CodingKeys: String, CodingKey {
            case goal, conversions
            case conversionRate = "conversion_rate"
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            goal = try c.decode(String.self, forKey: .goal)
            conversions = c.count(.conversions) ?? 0
            conversionRate = c.number(.conversionRate) ?? 0
        }
    }

    enum CodingKeys: String, CodingKey {
        case visitors, sessions, pageviews, revenue, refunds, payments, customers, kpi
        case newVisitors = "new_visitors"
        case bounceRate = "bounce_rate"
        case sessionDuration = "avg_session_duration"
        case newRevenue = "new_revenue"
        case renewalRevenue = "renewal_revenue"
        case conversionRate = "conversion_rate"
        case revenuePerVisitor = "revenue_per_visitor"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        visitors = try c.count(.visitors) ?? { throw DecodingError.keyNotFound(CodingKeys.visitors, .init(codingPath: c.codingPath, debugDescription: "No visitors")) }()
        newVisitors = c.count(.newVisitors) ?? 0
        sessions = c.count(.sessions) ?? 0
        pageviews = c.count(.pageviews) ?? 0
        bounceRate = c.number(.bounceRate) ?? 0
        sessionDuration = c.number(.sessionDuration) ?? 0
        revenue = c.number(.revenue)
        refunds = c.number(.refunds)
        newRevenue = c.number(.newRevenue)
        renewalRevenue = c.number(.renewalRevenue)
        payments = c.count(.payments)
        customers = c.count(.customers)
        conversionRate = c.number(.conversionRate)
        revenuePerVisitor = c.number(.revenuePerVisitor)
        kpi = try? c.decodeIfPresent(KPI.self, forKey: .kpi)
    }

    /// Revenue without refunds: the average order is what customers paid, not what was left of it.
    public var averageOrder: Double? {
        guard let revenue, let refunds, let payments, payments > 0 else { return nil }
        return (revenue + refunds) / Double(payments)
    }
}

/// One point of the chart.
public struct Point: Decodable, Sendable, Hashable, Identifiable {
    /// The bucket's label on the website's calendar: `2026-12-22`, or `2026-12-22T15:00`.
    public let label: String
    public let start: Date
    public let visitors: Int
    public let sessions: Int
    public let pageviews: Int
    public let bounceRate: Double
    public let sessionDuration: Double
    public let revenue: Double?
    public let payments: Int?
    public let customers: Int?
    public let conversions: Int?

    public var id: Date { start }

    enum CodingKeys: String, CodingKey {
        case start, visitors, sessions, pageviews, revenue, payments, customers, conversions
        case label = "date"
        case bounceRate = "bounce_rate"
        case sessionDuration = "avg_session_duration"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        label = c.text(.label) ?? ""
        start = Date(timeIntervalSince1970: try c.decode(Double.self, forKey: .start) / 1000)
        visitors = c.count(.visitors) ?? 0
        sessions = c.count(.sessions) ?? 0
        pageviews = c.count(.pageviews) ?? 0
        bounceRate = c.number(.bounceRate) ?? 0
        sessionDuration = c.number(.sessionDuration) ?? 0
        revenue = c.number(.revenue)
        payments = c.count(.payments)
        customers = c.count(.customers)
        conversions = c.count(.conversions)
    }
}

/// A row of a breakdown: a channel, a page, a country, a goal…
public struct BreakdownRow: Decodable, Sendable, Hashable, Identifiable {
    /// Revenue that couldn't be linked to a visit.
    public static let unattributed = "__unattributed__"

    public let value: String
    /// The favicon domain of a source, the country of a region or city.
    public let meta: String?
    public let visitors: Int
    public let sessions: Int?
    public let pageviews: Int?
    public let bounceRate: Double?
    public let sessionDuration: Double?
    public let completions: Int?
    public let revenue: Double?
    public let payments: Int?
    public let customers: Int?
    public let conversionRate: Double?
    public let revenuePerVisitor: Double?

    public var id: String { "\(meta ?? "")\u{0}\(value)" }
    public var isUnattributed: Bool { value == Self.unattributed }

    enum CodingKeys: String, CodingKey {
        case value, meta, visitors, sessions, pageviews, completions, revenue, payments, customers
        case bounceRate = "bounce_rate"
        case sessionDuration = "avg_session_duration"
        case conversionRate = "conversion_rate"
        case revenuePerVisitor = "revenue_per_visitor"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        value = c.text(.value) ?? ""
        meta = c.text(.meta)
        visitors = c.count(.visitors) ?? 0
        sessions = c.count(.sessions)
        pageviews = c.count(.pageviews)
        bounceRate = c.number(.bounceRate)
        sessionDuration = c.number(.sessionDuration)
        completions = c.count(.completions)
        revenue = c.number(.revenue)
        payments = c.count(.payments)
        customers = c.count(.customers)
        conversionRate = c.number(.conversionRate)
        revenuePerVisitor = c.number(.revenuePerVisitor)
    }
}

// MARK: - Funnels

public struct FunnelStep: Decodable, Sendable, Hashable {
    public enum Kind: String, Decodable, Sendable { case page, goal, payment }
    public let kind: Kind
    public let value: String?
    public let label: String?

    enum CodingKeys: String, CodingKey {
        case value, label
        case kind = "type"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        kind = c.text(.kind).flatMap(Kind.init) ?? .page
        value = c.text(.value)
        label = c.text(.label)
    }
}

public struct Funnel: Decodable, Sendable, Hashable, Identifiable {
    public let id: String
    public let name: String
    public let steps: [FunnelStep]

    enum CodingKeys: String, CodingKey { case id, name, steps }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = c.text(.name) ?? ""
        steps = c.list(.steps)
    }
}

public struct FunnelResult: Decodable, Sendable, Hashable {
    public let step: FunnelStep
    public let visitors: Int
    public let revenue: Double?
    /// From the first step.
    public let conversionRate: Double
    /// From the step before.
    public let stepConversionRate: Double
    public let dropoff: Int

    enum CodingKeys: String, CodingKey {
        case step, visitors, revenue, dropoff
        case conversionRate = "conversion_rate"
        case stepConversionRate = "step_conversion_rate"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        step = try c.decode(FunnelStep.self, forKey: .step)
        visitors = c.count(.visitors) ?? 0
        revenue = c.number(.revenue)
        conversionRate = c.number(.conversionRate) ?? 0
        stepConversionRate = c.number(.stepConversionRate) ?? 0
        dropoff = c.count(.dropoff) ?? 0
    }
}

// MARK: - Recurring revenue

public struct MRRReport: Decodable, Sendable {
    public let summary: Summary
    public let timeseries: [MRRPoint]

    enum CodingKeys: String, CodingKey { case summary, timeseries }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        summary = try c.decode(Summary.self, forKey: .summary)
        timeseries = c.list(.timeseries)
    }

    public struct Summary: Decodable, Sendable, Hashable {
        public let mrr: Double
        public let arr: Double
        public let subscribers: Int
        public let revenuePerSubscriber: Double
        public let mrrStart: Double
        public let subscribersStart: Int
        public let netChange: Double
        /// Nil when nobody was subscribed at the start.
        public let churnRate: Double?
        public let revenueChurnRate: Double?
        public let netRevenueRetention: Double?
        public let newSubscribers: Int
        public let churnedSubscribers: Int
        public let assumedInterval: Int
        public let movements: Movements

        enum CodingKeys: String, CodingKey {
            case mrr, arr, subscribers, arpu
            case mrrStart = "mrr_start"
            case subscribersStart = "subscribers_start"
            case netChange = "net_change"
            case churnRate = "churn_rate"
            case revenueChurnRate = "revenue_churn_rate"
            case netRevenueRetention = "net_revenue_retention"
            case newSubscribers = "new_subscribers"
            case churnedSubscribers = "churned_subscribers"
            case assumedInterval = "assumed_interval"
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            mrr = c.number(.mrr) ?? 0
            arr = c.number(.arr) ?? 0
            subscribers = c.count(.subscribers) ?? 0
            revenuePerSubscriber = c.number(.arpu) ?? 0
            mrrStart = c.number(.mrrStart) ?? 0
            subscribersStart = c.count(.subscribersStart) ?? 0
            netChange = c.number(.netChange) ?? 0
            churnRate = c.number(.churnRate)
            revenueChurnRate = c.number(.revenueChurnRate)
            netRevenueRetention = c.number(.netRevenueRetention)
            newSubscribers = c.count(.newSubscribers) ?? 0
            churnedSubscribers = c.count(.churnedSubscribers) ?? 0
            assumedInterval = c.count(.assumedInterval) ?? 0
            movements = try Movements(from: decoder)
        }
    }
}

/// What changed MRR. Contraction and churn are negative.
public struct Movements: Decodable, Sendable, Hashable {
    public let new: Double
    public let expansion: Double
    public let reactivation: Double
    public let contraction: Double
    public let churn: Double

    enum CodingKeys: String, CodingKey { case new, expansion, reactivation, contraction, churn }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        new = c.number(.new) ?? 0
        expansion = c.number(.expansion) ?? 0
        reactivation = c.number(.reactivation) ?? 0
        contraction = c.number(.contraction) ?? 0
        churn = c.number(.churn) ?? 0
    }
}

public struct MRRPoint: Decodable, Sendable, Hashable, Identifiable {
    public let label: String
    public let start: Date
    public let mrr: Double
    public let subscribers: Int
    public let movements: Movements

    public var id: Date { start }

    enum CodingKeys: String, CodingKey {
        case start, mrr, subscribers
        case label = "date"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        label = c.text(.label) ?? ""
        start = Date(timeIntervalSince1970: try c.decode(Double.self, forKey: .start) / 1000)
        mrr = c.number(.mrr) ?? 0
        subscribers = c.count(.subscribers) ?? 0
        movements = try Movements(from: decoder)
    }
}

/// MRR by what brought the subscribers in.
public struct MRRGroupRow: Decodable, Sendable, Hashable, Identifiable {
    public let value: String
    public let meta: String?
    public let mrr: Double
    public let subscribers: Int
    public let newMRR: Double
    public let churnedMRR: Double

    public var id: String { value }

    enum CodingKeys: String, CodingKey {
        case value, meta, mrr, subscribers
        case newMRR = "new_mrr"
        case churnedMRR = "churned_mrr"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        value = c.text(.value) ?? ""
        meta = c.text(.meta)
        mrr = c.number(.mrr) ?? 0
        subscribers = c.count(.subscribers) ?? 0
        newMRR = c.number(.newMRR) ?? 0
        churnedMRR = c.number(.churnedMRR) ?? 0
    }
}

/// Lifetime value of the customers won in a period, by what first brought them.
public struct LifetimeValueRow: Decodable, Sendable, Hashable, Identifiable {
    public let value: String
    public let meta: String?
    public let customers: Int
    public let revenue: Double
    public let averageValue: Double
    public let repeatRate: Double

    public var id: String { value }

    enum CodingKeys: String, CodingKey {
        case value, meta, customers, revenue
        case averageValue = "avg_ltv"
        case repeatRate = "repeat_rate"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        value = c.text(.value) ?? ""
        meta = c.text(.meta)
        customers = c.count(.customers) ?? 0
        revenue = c.number(.revenue) ?? 0
        averageValue = c.number(.averageValue) ?? 0
        repeatRate = c.number(.repeatRate) ?? 0
    }
}

// MARK: - Notes and goals

/// A note that someone wrote on the chart in the dashboard.
public struct Note: Decodable, Sendable, Hashable, Identifiable {
    public let id: String
    public let date: Date
    public let text: String
    public let url: URL?

    enum CodingKeys: String, CodingKey { case id, ts, text, url }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        date = Date(timeIntervalSince1970: try c.decode(Double.self, forKey: .ts) / 1000)
        text = c.text(.text) ?? ""
        url = c.link(.url)
    }
}

extension [Point] {
    /// The chart's bucket that a moment is in.
    public func index(of date: Date, until end: Date?) -> Int? {
        guard let index = lastIndex(where: { $0.start <= date }), end.map({ date < $0 }) ?? true else { return nil }
        return index
    }
}

/// Something sent along with a goal, such as a plan's name, and how often each value was.
public struct GoalProperty: Decodable, Sendable, Hashable, Identifiable {
    public struct Entry: Decodable, Sendable, Hashable, Identifiable {
        public let value: String
        public let completions: Int
        public let visitors: Int
        public var id: String { value }

        enum CodingKeys: String, CodingKey { case value, completions, visitors }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            value = c.text(.value) ?? ""
            completions = c.count(.completions) ?? 0
            visitors = c.count(.visitors) ?? 0
        }
    }

    public let key: String
    public let values: [Entry]
    public var id: String { key }

    enum CodingKeys: String, CodingKey { case key, values }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        key = try c.decode(String.self, forKey: .key)
        values = c.list(.values)
    }
}
