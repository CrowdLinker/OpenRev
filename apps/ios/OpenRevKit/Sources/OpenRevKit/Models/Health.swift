import Foundation

// What's wrong with a website, whether it's up, and how fast its pages are.

public struct HealthReport: Decodable, Sendable {
    public struct Problem: Decodable, Sendable, Hashable, Identifiable {
        public enum Level: String, Sendable, Hashable, CaseIterable { case high, medium, low }

        /// Where people came from who ended up on a broken page.
        public struct Origin: Decodable, Sendable, Hashable {
            /// A page of the website itself.
            public let page: String?
            public let address: String?
            public let source: String?
            public let visits: Int

            enum CodingKeys: String, CodingKey { case page, address, source, visits }

            public init(from decoder: Decoder) throws {
                let c = try decoder.container(keyedBy: CodingKeys.self)
                page = c.text(.page)
                address = c.text(.address)
                source = c.text(.source)
                visits = c.count(.visits) ?? 0
            }
        }

        private struct Detail: Decodable {
            let from: [Origin]
            enum CodingKeys: String, CodingKey { case from }
            init(from decoder: Decoder) throws { from = try decoder.container(keyedBy: CodingKeys.self).list(.from) }
        }

        public let kind: String
        public let target: String
        public let level: Level
        public let title: String
        public let text: String
        public let fix: String
        /// Nil for people who can't see revenue.
        public let revenue: Double?
        public let start: Date?
        public let end: Date?
        public let origins: [Origin]
        public var id: String { "\(kind) \(target) \(start?.timeIntervalSince1970 ?? 0)" }

        /// The website doesn't answer.
        public var isOutage: Bool { kind == "offline" || kind == "site_down" }
        /// Revenue is about sales without a source, and not about a page's visitors.
        public var isAboutSales: Bool { kind == "payments_untraced" }

        enum CodingKeys: String, CodingKey {
            case kind, target, level, title, text, fix, revenue, detail
            case start = "started_at"
            case end = "ended_at"
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            kind = c.text(.kind) ?? ""
            target = c.text(.target) ?? ""
            level = c.text(.level).flatMap(Level.init) ?? .low
            title = try c.decode(String.self, forKey: .title)
            text = c.text(.text) ?? ""
            fix = c.text(.fix) ?? ""
            revenue = c.number(.revenue)
            start = c.date(.start)
            end = c.date(.end)
            origins = c.part(.detail, Detail.self)?.from ?? []
        }
    }

    /// The daily look at the website itself.
    public struct SiteCheck: Decodable, Sendable, Hashable {
        public enum Outcome: String, Sendable, Hashable {
            case ok, refused, slow
            case notAllowed = "not_allowed"
            case noAnswer = "no_answer"
            case noVisits = "no_visits"
        }
        public let isOn: Bool
        public let checked: Date?
        public let outcome: Outcome?
        public let pages: Int

        enum CodingKeys: String, CodingKey {
            case outcome, pages
            case isOn = "on"
            case checked = "checked_at"
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            isOn = c.flag(.isOn)
            checked = c.date(.checked)
            outcome = c.text(.outcome).flatMap(Outcome.init)
            pages = c.count(.pages) ?? 0
        }
    }

    public struct Uptime: Decodable, Sendable, Hashable {
        public enum State: String, Sendable, Hashable { case waiting, unknown, up, down }
        /// Why there's no telling.
        public enum Reason: String, Sendable, Hashable {
            case refused, visitors, never, server, late
            case notAllowed = "not_allowed"
            case noVisits = "no_visits"
        }

        public struct Period: Decodable, Sendable, Hashable, Identifiable {
            public let days: Int
            /// The share of the time measured that it was up. Nil when nothing was measured.
            public let up: Double?
            public let measured: Double
            public var id: Int { days }

            enum CodingKeys: String, CodingKey { case days, up, measured }

            public init(from decoder: Decoder) throws {
                let c = try decoder.container(keyedBy: CodingKeys.self)
                days = try c.decode(Int.self, forKey: .days)
                up = c.number(.up)
                measured = c.number(.measured) ?? 0
            }
        }

        public struct Outage: Decodable, Sendable, Hashable, Identifiable {
            public let start: Date
            public let end: Date?
            /// `unreachable`, `certificate`, `circles`, or an error's number.
            public let reason: String
            /// Its length is known to a few minutes. Otherwise it was at least that long.
            public let isSure: Bool
            public var id: Date { start }

            enum CodingKeys: String, CodingKey {
                case reason
                case start = "started_at"
                case end = "ended_at"
                case isSure = "sure"
            }

            public init(from decoder: Decoder) throws {
                let c = try decoder.container(keyedBy: CodingKeys.self)
                start = Date(timeIntervalSince1970: try c.decode(Double.self, forKey: .start) / 1000)
                end = c.date(.end)
                reason = c.text(.reason) ?? ""
                isSure = c.flag(.isSure)
            }
        }

        public let isOn: Bool
        public let state: State?
        public let reason: Reason?
        public let checked: Date?
        /// Minutes between two looks.
        public let interval: Int
        public let periods: [Period]
        public let outages: [Outage]

        enum CodingKeys: String, CodingKey {
            case state, periods, outages
            case isOn = "on"
            case reason = "why"
            case checked = "checked_at"
            case interval = "every_minutes"
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            isOn = c.flag(.isOn)
            state = c.text(.state).flatMap(State.init)
            reason = c.text(.reason).flatMap(Reason.init)
            checked = c.date(.checked)
            interval = c.count(.interval) ?? 5
            periods = c.list(.periods)
            outages = c.list(.outages)
        }
    }

    public struct PageErrors: Decodable, Sendable, Hashable {
        public let isOn: Bool
        /// Any came in within the last 7 days.
        public let hasAny: Bool
        /// How many the daily limit left out.
        public let leftOut: Int

        private struct Day: Decodable {
            let errors: Int
            enum CodingKeys: String, CodingKey { case errors }
            init(from decoder: Decoder) throws { errors = try decoder.container(keyedBy: CodingKeys.self).count(.errors) ?? 0 }
        }

        enum CodingKeys: String, CodingKey {
            case isOn = "on"
            case hasAny = "collected"
            case leftOut = "left_out"
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            isOn = c.flag(.isOn)
            hasAny = c.flag(.hasAny)
            leftOut = c.list(.leftOut, of: Day.self).reduce(0) { $0 + $1.errors }
        }
    }

    /// Worst first.
    public let problems: [Problem]
    public let ignored: [Problem]
    /// Those that ended in the last 30 days.
    public let ended: [Problem]
    public let checked: Date?
    public let lastPageview: Date?
    /// In the last 7 days.
    public let pageviews: Int
    /// There were enough visits to know what's normal.
    public let hasEnough: Bool
    public let siteCheck: SiteCheck?
    /// Nil on servers that don't watch websites.
    public let uptime: Uptime?
    public let pageErrors: PageErrors?

    enum CodingKeys: String, CodingKey {
        case problems, ignored, ended, pageviews, uptime
        case checked = "checked_at"
        case lastPageview = "last_pageview"
        case hasEnough = "enough"
        case siteCheck = "site_check"
        case pageErrors = "page_errors"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        problems = try c.decode([Lossy<Problem>].self, forKey: .problems).compactMap(\.value)
        ignored = c.list(.ignored)
        ended = c.list(.ended)
        checked = c.date(.checked)
        lastPageview = c.date(.lastPageview)
        pageviews = c.count(.pageviews) ?? 0
        hasEnough = c.flag(.hasEnough)
        siteCheck = c.part(.siteCheck)
        uptime = c.part(.uptime)
        pageErrors = c.part(.pageErrors)
    }

    /// Nobody should have to look for these: the website is down, or something costs visitors or sales right now.
    public var urgent: [Problem] {
        problems.filter { $0.isOutage || $0.level == .high }.sorted { $0.isOutage && !$1.isOutage }
    }
}

// MARK: - Speed

public struct SpeedReport: Decodable, Sendable {
    public enum Metric: String, Sendable, Hashable, CaseIterable, Identifiable {
        case lcp, inp, cls, fcp, ttfb
        public var id: String { rawValue }

        /// Google's limits: good up to the first, poor above the second. Milliseconds, except for `cls`.
        public var limits: (good: Double, poor: Double) {
            switch self {
            case .lcp: (2500, 4000)
            case .inp: (200, 500)
            case .cls: (0.1, 0.25)
            case .fcp: (1800, 3000)
            case .ttfb: (800, 1800)
            }
        }
    }

    public enum Rating: String, Sendable, Hashable, CaseIterable {
        case good, poor
        case needsWork = "needs_work"
    }

    public enum Device: String, Sendable, Hashable, CaseIterable, Identifiable {
        case desktop, mobile, tablet
        public var id: String { rawValue }
    }

    public struct Stat: Decodable, Sendable, Hashable {
        /// Three out of four page loads were this fast or faster.
        public let value: Double
        public let rating: Rating
        /// How many page loads were measured.
        public let loads: Int
        /// Too few to rely on.
        public let isWeak: Bool
        public let good: Double
        public let needsWork: Double
        public let poor: Double

        enum CodingKeys: String, CodingKey {
            case rating, good, poor
            case value = "p75"
            case loads = "samples"
            case isWeak = "few"
            case needsWork = "needs_work"
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            value = try c.decode(Double.self, forKey: .value)
            rating = c.text(.rating).flatMap(Rating.init) ?? .needsWork
            loads = c.count(.loads) ?? 0
            isWeak = c.flag(.isWeak)
            good = c.number(.good) ?? 0
            needsWork = c.number(.needsWork) ?? 0
            poor = c.number(.poor) ?? 0
        }
    }

    public struct Stats: Decodable, Sendable, Hashable {
        private let values: [Metric: Stat]
        public subscript(_ metric: Metric) -> Stat? { values[metric] }
        public var isEmpty: Bool { values.isEmpty }
        /// Not every browser measures everything.
        public var loads: Int { values.values.map(\.loads).max() ?? 0 }

        private enum CodingKeys: String, CodingKey { case lcp, inp, cls, fcp, ttfb }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            var values: [Metric: Stat] = [:]
            for metric in Metric.allCases {
                if let key = CodingKeys(rawValue: metric.rawValue) { values[metric] = c.part(key, Stat.self) }
            }
            self.values = values
        }
    }

    public struct Point: Decodable, Sendable, Hashable, Identifiable {
        public let label: String
        public let start: Date
        public let stats: Stats
        public var id: Date { start }

        enum CodingKeys: String, CodingKey {
            case start
            case label = "date"
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            label = c.text(.label) ?? ""
            start = Date(timeIntervalSince1970: try c.decode(Double.self, forKey: .start) / 1000)
            stats = try Stats(from: decoder)
        }
    }

    public struct Fix: Decodable, Sendable, Hashable, Identifiable {
        public let page: String
        public let metric: Metric
        public let value: Double
        public let rating: Rating
        /// The share of loads that aren't good.
        public let share: Double
        public let visitors: Int
        public let revenue: Double?
        public var id: String { "\(page) \(metric.rawValue)" }

        enum CodingKeys: String, CodingKey {
            case page, metric, rating, share, visitors, revenue
            case value = "p75"
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            page = c.text(.page) ?? "/"
            guard let metric = c.text(.metric).flatMap(Metric.init) else {
                throw DecodingError.dataCorruptedError(forKey: .metric, in: c, debugDescription: "A measure this app doesn't know")
            }
            self.metric = metric
            value = c.number(.value) ?? 0
            rating = c.text(.rating).flatMap(Rating.init) ?? .needsWork
            share = c.number(.share) ?? 0
            visitors = c.count(.visitors) ?? 0
            revenue = c.number(.revenue)
        }
    }

    /// Whether visits with fast pages converted more often than those with slow ones.
    public struct Comparison: Decodable, Sendable, Hashable {
        public enum Verdict: String, Sendable, Hashable {
            case fast, slow, none
            case tooLittle = "too_little"
        }

        public struct Group: Decodable, Sendable, Hashable {
            public let visits: Int
            public let conversions: Int
            public let conversionRate: Double
            public let revenue: Double?

            enum CodingKeys: String, CodingKey {
                case visits, conversions, revenue
                case conversionRate = "conversion_rate"
            }

            public init(from decoder: Decoder) throws {
                let c = try decoder.container(keyedBy: CodingKeys.self)
                visits = c.count(.visits) ?? 0
                conversions = c.count(.conversions) ?? 0
                conversionRate = c.number(.conversionRate) ?? 0
                revenue = c.number(.revenue)
            }
        }

        public let fast: Group
        public let slow: Group
        public let verdict: Verdict

        enum CodingKeys: String, CodingKey { case fast, slow, verdict }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            fast = try c.decode(Group.self, forKey: .fast)
            slow = try c.decode(Group.self, forKey: .slow)
            verdict = c.text(.verdict).flatMap(Verdict.init) ?? .tooLittle
        }
    }

    /// A page, a device, a country or a browser.
    public struct Row: Decodable, Sendable, Hashable, Identifiable {
        public let value: String
        public let stats: Stats
        /// Only for pages.
        public let visitors: Int?
        public let revenue: Double?
        public var id: String { value }

        enum CodingKeys: String, CodingKey { case value, page, visitors, revenue }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            value = c.text(.page) ?? c.text(.value) ?? ""
            stats = try Stats(from: decoder)
            visitors = c.count(.visitors)
            revenue = c.number(.revenue)
        }
    }

    /// The website measures speed now.
    public let isOn: Bool
    /// The share of visits that are measured.
    public let sampleRate: Double
    public let interval: Granularity
    public let summary: Stats
    public let timeseries: [Point]
    public let fixFirst: [Fix]
    /// `purchase`, `goal`, or nil when there's neither to compare.
    public let convertedBy: String?
    public let goal: String?
    public let visits: Comparison?
    public let pages: [Row]
    public let devices: [Row]
    public let countries: [Row]
    public let browsers: [Row]

    enum CodingKeys: String, CodingKey {
        case interval, summary, timeseries, goal, visits, pages, devices, countries, browsers
        case isOn = "enabled"
        case sampleRate = "sample_rate"
        case fixFirst = "fix_first"
        case convertedBy = "converted_by"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        isOn = c.flag(.isOn)
        sampleRate = c.number(.sampleRate) ?? 1
        interval = c.text(.interval).flatMap(Granularity.init) ?? .day
        summary = try c.decode(Stats.self, forKey: .summary)
        timeseries = c.list(.timeseries)
        fixFirst = c.list(.fixFirst)
        convertedBy = c.text(.convertedBy)
        goal = c.text(.goal)
        visits = c.part(.visits)
        pages = c.list(.pages)
        devices = c.list(.devices)
        countries = c.list(.countries)
        browsers = c.list(.browsers)
    }
}
