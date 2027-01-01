import Foundation

/// A day on the website's calendar, whatever the phone's time zone.
public struct CalendarDay: Hashable, Codable, Sendable, Comparable, CustomStringConvertible {
    public let year: Int
    public let month: Int
    public let day: Int

    public init(year: Int, month: Int, day: Int) {
        self.year = year
        self.month = month
        self.day = day
    }

    public init(_ date: Date, in timeZone: TimeZone) {
        let parts = Calendar.gregorian(timeZone).dateComponents([.year, .month, .day], from: date)
        self.init(year: parts.year ?? 1970, month: parts.month ?? 1, day: parts.day ?? 1)
    }

    /// Reads the date part of `2026-12-22` and `2026-12-22T15:00`.
    public init?(_ text: String) {
        let parts = text.prefix(10).split(separator: "-").compactMap { Int($0) }
        guard parts.count == 3, (1...12).contains(parts[1]), (1...31).contains(parts[2]) else { return nil }
        self.init(year: parts[0], month: parts[1], day: parts[2])
    }

    public func date(in timeZone: TimeZone) -> Date {
        Calendar.gregorian(timeZone).date(from: DateComponents(year: year, month: month, day: day)) ?? .distantPast
    }

    public func adding(days: Int) -> CalendarDay {
        CalendarDay(Calendar.gregorian(.gmt).date(byAdding: .day, value: days, to: date(in: .gmt)) ?? date(in: .gmt), in: .gmt)
    }

    /// The first day of its week, which begins on Monday as on the server.
    var monday: CalendarDay {
        let weekday = Calendar.gregorian(.gmt).component(.weekday, from: date(in: .gmt))
        return adding(days: -((weekday + 5) % 7))
    }

    public var description: String {
        func pad(_ value: Int, _ width: Int) -> String {
            let text = String(value)
            return String(repeating: "0", count: max(0, width - text.count)) + text
        }
        return "\(pad(year, 4))-\(pad(month, 2))-\(pad(day, 2))"
    }

    public static func < (a: CalendarDay, b: CalendarDay) -> Bool {
        (a.year, a.month, a.day) < (b.year, b.month, b.day)
    }
}

extension Calendar {
    static func gregorian(_ timeZone: TimeZone) -> Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone
        return calendar
    }
}

public enum Period: Hashable, Codable, Sendable {
    case today, yesterday, last24Hours, last7Days, last30Days, last90Days
    case weekToDate, monthToDate, yearToDate, last12Months, allTime
    /// Both days are included.
    case custom(CalendarDay, CalendarDay)

    public static let presets: [Period] = [
        .today, .yesterday, .last24Hours, .last7Days, .last30Days, .last90Days, .weekToDate, .monthToDate, .yearToDate, .last12Months, .allTime,
    ]

    var parameters: [URLQueryItem] {
        switch self {
        case .custom(let from, let to):
            [URLQueryItem(name: "from", value: min(from, to).description), URLQueryItem(name: "to", value: max(from, to).description)]
        default: [URLQueryItem(name: "period", value: code)]
        }
    }

    /// The API's name for it.
    public var code: String {
        switch self {
        case .today: "today"
        case .yesterday: "yesterday"
        case .last24Hours: "24h"
        case .last7Days: "7d"
        case .last30Days: "30d"
        case .last90Days: "90d"
        case .weekToDate: "wtd"
        case .monthToDate: "mtd"
        case .yearToDate: "ytd"
        case .last12Months: "12m"
        case .allTime: "all"
        case .custom: "custom"
        }
    }

    /// Granularities that make a readable chart, the server's own choice first. The server refuses hours past 31 days.
    public func granularities(now: Date = .now, timeZone: TimeZone = .gmt) -> [Granularity] {
        switch self {
        case .today, .yesterday, .last24Hours: [.hour]
        case .last7Days, .weekToDate: [.day, .hour]
        case .last30Days: [.day, .week]
        case .monthToDate: [.day, .hour, .week]
        case .last90Days: [.day, .week, .month]
        case .yearToDate, .allTime: [.month, .week, .day]
        case .last12Months: [.month, .week]
        case .custom(let from, let to):
            switch (max(from, to).date(in: .gmt).timeIntervalSince(min(from, to).date(in: .gmt)) / 86_400) + 1 {
            case ...2: [.hour]
            case ...31: [.day, .hour, .week]
            case ...120: [.day, .week, .month]
            case ...400: [.week, .month, .day]
            default: [.month, .week]
            }
        }
    }
}

public enum ReportDimension: String, Codable, Sendable, CaseIterable, Identifiable {
    case channel, source, referrer
    case campaign = "utm_campaign"
    case utmSource = "utm_source"
    case utmMedium = "utm_medium"
    case utmTerm = "utm_term"
    case utmContent = "utm_content"
    case ref
    case page
    case entryPage = "entry_page"
    case exitPage = "exit_page"
    case hostname, outbound
    case country, region, city
    case device, browser, os
    case goal

    public var id: String { rawValue }
}

public struct Filter: Hashable, Codable, Sendable, Identifiable {
    public enum Match: String, Codable, Sendable, CaseIterable {
        case `is`
        case isNot = "is_not"
        case contains
        case doesNotContain = "not_contains"
    }

    public var dimension: ReportDimension
    public var match: Match
    public var values: [String]

    public init(_ dimension: ReportDimension, _ match: Match, _ values: [String]) {
        self.dimension = dimension
        self.match = match
        self.values = values
    }

    public init(_ dimension: ReportDimension, _ values: [String]) { self.init(dimension, .is, values) }

    public var id: String { "\(dimension.rawValue) \(match.rawValue) \(values.joined(separator: "|"))" }

    enum CodingKeys: String, CodingKey {
        case dimension = "dim"
        case match = "op"
        case values
    }
}

/// What a report covers: a website, a period and filters.
public struct Scope: Hashable, Sendable {
    /// Nil with a website key, which only knows its own website.
    public var websiteID: String?
    public var period: Period
    public var filters: [Filter]

    /// The server refuses more.
    public static let maximumFilters = 10
    /// The server ignores a filter's further values.
    public static let maximumValues = 20

    public init(websiteID: String?, period: Period, filters: [Filter] = []) {
        self.websiteID = websiteID
        self.period = period
        self.filters = filters
    }

    /// The same scope, narrowed. A filter that's already there isn't repeated.
    public func filtered(by filter: Filter) -> Scope {
        guard !filters.contains(filter), filters.count < Self.maximumFilters else { return self }
        var copy = self
        copy.filters.append(filter)
        return copy
    }

    /// For what filters don't apply to.
    public var unfiltered: Scope { Scope(websiteID: websiteID, period: period) }

    /// The same without a filter, for the report of just that filter's value.
    public func without(_ filter: Filter) -> Scope { Scope(websiteID: websiteID, period: period, filters: filters.filter { $0 != filter }) }

    var parameters: [URLQueryItem] {
        var items: [URLQueryItem] = []
        if let websiteID { items.append(URLQueryItem(name: "websiteId", value: websiteID)) }
        items += period.parameters
        if !filters.isEmpty {
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
            items.append(URLQueryItem(name: "filters", value: (try? encoder.encode(filters)).map { String(decoding: $0, as: UTF8.self) }))
        }
        return items
    }
}
