import OpenRevKit
import SwiftUI

extension Period {
    var title: String {
        switch self {
        case .today: String(localized: "Today")
        case .yesterday: String(localized: "Yesterday")
        case .last24Hours: String(localized: "Last 24 hours")
        case .last7Days: String(localized: "Last 7 days")
        case .last30Days: String(localized: "Last 30 days")
        case .last90Days: String(localized: "Last 90 days")
        case .weekToDate: String(localized: "Week to date")
        case .monthToDate: String(localized: "Month to date")
        case .yearToDate: String(localized: "Year to date")
        case .last12Months: String(localized: "Last 12 months")
        case .allTime: String(localized: "All time")
        case .custom(let from, let to): Formats().days(from: from, to: to)
        }
    }
}

extension Payment {
    /// What happened, in words. They say that money went back, so the amount has no minus.
    func title(_ formats: Formats, currency: String) -> String {
        let amount = formats.money(abs(revenue), revenueCurrency ?? currency, .regular)
        return switch kind {
        case .new: String(localized: "Paid \(amount)")
        case .renewal: String(localized: "Renewed for \(amount)")
        case .refund: String(localized: "Refunded \(amount)")
        }
    }
}

extension Origin {
    /// `Google · ad`: paid visits must never look like free ones. Nil without a source, and for a channel's own name.
    var sourceName: String? { source.map { SourceName.of($0, channel: channel) } }
}

enum SourceName {
    static func of(_ source: String, channel: String?) -> String { Channels.isAd(channel) ? String(localized: "\(source) · ad") : source }
}

extension Granularity {
    var title: LocalizedStringResource {
        switch self {
        case .hour: "By hour"
        case .day: "By day"
        case .week: "By week"
        case .month: "By month"
        }
    }
}

extension ReportDimension {
    var title: LocalizedStringResource {
        switch self {
        case .channel: "Channels"
        case .source: "Sources"
        case .referrer: "Referrer domains"
        case .campaign: "Campaigns"
        case .utmSource: "UTM sources"
        case .utmMedium: "UTM mediums"
        case .utmTerm: "UTM terms"
        case .utmContent: "UTM contents"
        case .ref: "Ref tags"
        case .page: "Pages"
        case .entryPage: "Entry pages"
        case .exitPage: "Exit pages"
        case .hostname: "Hostnames"
        case .outbound: "Exit links"
        case .country: "Countries"
        case .region: "Regions"
        case .city: "Cities"
        case .device: "Devices"
        case .browser: "Browsers"
        case .os: "Systems"
        case .goal: "Goals"
        }
    }

    /// One of them, for filters.
    var singular: LocalizedStringResource {
        switch self {
        case .channel: "Channel"
        case .source: "Source"
        case .referrer: "Referrer domain"
        case .campaign: "Campaign"
        case .utmSource: "UTM source"
        case .utmMedium: "UTM medium"
        case .utmTerm: "UTM term"
        case .utmContent: "UTM content"
        case .ref: "Ref tag"
        case .page: "Page"
        case .entryPage: "Entry page"
        case .exitPage: "Exit page"
        case .hostname: "Hostname"
        case .outbound: "Exit link"
        case .country: "Country"
        case .region: "Region"
        case .city: "City"
        case .device: "Device"
        case .browser: "Browser"
        case .os: "System"
        case .goal: "Goal"
        }
    }

    var symbol: String {
        switch self {
        case .channel: "arrow.triangle.branch"
        case .source, .referrer: "link"
        case .campaign, .utmSource, .utmMedium, .utmTerm, .utmContent, .ref: "megaphone"
        case .page: "doc.text"
        case .entryPage: "arrow.right.to.line"
        case .exitPage, .outbound: "arrow.up.right"
        case .hostname: "globe"
        case .country, .region, .city: "mappin.and.ellipse"
        case .device: "iphone"
        case .browser: "safari"
        case .os: "gearshape"
        case .goal: "flag.checkered"
        }
    }

    /// A row's value as people read it.
    func display(_ value: String, _ formats: Formats) -> String {
        if value == BreakdownRow.unattributed { return String(localized: "Not linked to a visit") }
        if value.isEmpty {
            switch self {
            case .channel, .source, .referrer: return String(localized: "Direct / None")
            default: return String(localized: "None")
            }
        }
        switch self {
        case .country: return formats.country(value) ?? value
        case .device: return DeviceName.of(value)
        default: return value
        }
    }
}

enum DeviceName {
    static func of(_ value: String) -> String {
        switch value.lowercased() {
        case "mobile": String(localized: "Phone")
        case "desktop": String(localized: "Computer")
        case "tablet": String(localized: "Tablet")
        default: value.prefix(1).uppercased() + value.dropFirst()
        }
    }

    static func symbol(_ value: String?) -> String {
        switch value?.lowercased() {
        case "mobile": "iphone"
        case "tablet": "ipad"
        case "desktop": "desktopcomputer"
        default: "questionmark.square.dashed"
        }
    }
}

extension Filter.Match {
    var title: LocalizedStringResource {
        switch self {
        case .is: "is"
        case .isNot: "is not"
        case .contains: "contains"
        case .doesNotContain: "doesn't contain"
        }
    }
}

extension Filter {
    func summary(_ formats: Formats) -> String {
        let values = values.map { dimension.display($0, formats) }.formatted(.list(type: .or).locale(formats.locale))
        switch match {
        case .is: return values
        default: return "\(String(localized: dimension.singular)) \(String(localized: match.title)) \(values)"
        }
    }
}

extension AcquisitionGroup {
    var title: LocalizedStringResource { dimension.title }
}

/// A figure of the reports.
enum Metric: String, CaseIterable, Identifiable, Hashable {
    /// `goal` is the website's "#1 KPI": the goal its owner chose to follow, if any.
    case visitors, revenue, conversionRate, revenuePerVisitor, goal, visits, pageviews, bounceRate, visitDuration
    var id: String { rawValue }

    var title: LocalizedStringResource {
        switch self {
        case .visitors: "Visitors"
        case .revenue: "Revenue"
        case .conversionRate: "Conversion"
        case .revenuePerVisitor: "Revenue per visitor"
        case .goal: "Goal"
        case .visits: "Visits"
        case .pageviews: "Page views"
        case .bounceRate: "Bounce rate"
        case .visitDuration: "Visit duration"
        }
    }

    /// The goal goes by its own name.
    func name(_ metrics: Metrics?) -> String { self == .goal ? metrics?.kpi?.goal ?? String(localized: title) : String(localized: title) }

    var isMoney: Bool { self == .revenue || self == .revenuePerVisitor || self == .conversionRate }
    var isBetterWhenLower: Bool { self == .bounceRate }
    /// Totals are drawn from zero as bars; rates as a line.
    var isTotal: Bool { [.visitors, .revenue, .visits, .pageviews].contains(self) }

    func value(_ metrics: Metrics) -> Double? {
        switch self {
        case .visitors: Double(metrics.visitors)
        case .revenue: metrics.revenue
        case .conversionRate: metrics.conversionRate
        case .revenuePerVisitor: metrics.revenuePerVisitor
        case .goal: metrics.kpi?.conversionRate
        case .visits: Double(metrics.sessions)
        case .pageviews: Double(metrics.pageviews)
        case .bounceRate: metrics.bounceRate
        case .visitDuration: metrics.sessionDuration
        }
    }

    func value(_ point: OpenRevKit.Point) -> Double? {
        switch self {
        case .visitors: Double(point.visitors)
        case .revenue: point.revenue
        case .conversionRate:
            point.customers.map { point.visitors > 0 ? min(1, Double($0) / Double(point.visitors)) : 0 }
        case .revenuePerVisitor: point.revenue.map { point.visitors > 0 ? $0 / Double(point.visitors) : 0 }
        case .goal: point.conversions.map { point.visitors > 0 ? min(1, Double($0) / Double(point.visitors)) : 0 }
        case .visits: Double(point.sessions)
        case .pageviews: Double(point.pageviews)
        case .bounceRate: point.bounceRate
        case .visitDuration: point.sessionDuration
        }
    }

    func text(_ value: Double?, currency: String, _ formats: Formats) -> String {
        guard let value else { return "–" }
        switch self {
        case .visitors, .visits, .pageviews: return formats.count(Int(value))
        case .revenue: return formats.money(value, currency)
        case .revenuePerVisitor: return formats.money(value, currency, .regular)
        case .conversionRate, .goal, .bounceRate: return formats.percent(value)
        case .visitDuration: return formats.duration(value)
        }
    }
}

extension SocialPost.Platform {
    var title: String { self == .x ? "X" : "Hacker News" }
}

extension CrawlerCategory {
    var title: LocalizedStringResource {
        switch self {
        case .training: "AI training"
        case .search: "AI search"
        case .assistant: "AI assistants"
        case .searchEngine: "Search engines"
        }
    }

    /// What they come for.
    var purpose: LocalizedStringResource {
        switch self {
        case .training: "to train models"
        case .search: "for AI answers"
        case .assistant: "because someone asked"
        case .searchEngine: "for comparison"
        }
    }

    var color: Color {
        switch self {
        case .training: .brand
        case .search: .cyan
        case .assistant: .orange
        case .searchEngine: .gray
        }
    }
}

extension LoadProblem {
    var title: String {
        switch self {
        case .offline: String(localized: "You're offline")
        case .unreachable: String(localized: "The server doesn't answer")
        case .timedOut: String(localized: "The server took too long")
        case .signedOut: String(localized: "Signed out")
        case .notAllowed: String(localized: "No access")
        case .notFound: String(localized: "Not found")
        case .busy: String(localized: "The server is busy")
        case .server: String(localized: "The server had a problem")
        case .unreadable: String(localized: "Unexpected answer")
        }
    }

    /// What the server said about it, in its own words.
    var message: String? {
        switch self {
        case .notAllowed(let message), .notFound(let message), .server(let message): message.isEmpty ? nil : message
        default: nil
        }
    }

    var advice: String {
        switch self {
        case .offline: String(localized: "Check your connection and try again.")
        case .unreachable: String(localized: "It may be down, or only reachable from your own network.")
        case .timedOut: String(localized: "Large websites can take a while. Try again, or look at a shorter period.")
        case .signedOut: String(localized: "This token no longer works. Connect the server again to go on.")
        // The server knows why: what the person may see, or what this device was paired for.
        case .notAllowed(let message): message.isEmpty ? String(localized: "Your account can't see this. The website's owner can change that.") : message
        case .notFound: String(localized: "It may have been deleted.")
        case .busy: String(localized: "Try again in a moment.")
        case .server(let message): message
        case .unreadable: String(localized: "This app may be older or newer than your OpenRev. Update both.")
        }
    }

    var symbol: String {
        switch self {
        case .offline: "wifi.slash"
        case .signedOut: "key.slash"
        case .notAllowed: "lock"
        case .notFound: "questionmark.folder"
        case .busy, .timedOut: "hourglass"
        default: "exclamationmark.icloud"
        }
    }
}

extension ConnectionProblem {
    var text: String {
        switch self {
        case .emptyAddress: String(localized: "Enter the address of your OpenRev.")
        case .badAddress: String(localized: "That doesn't look like a web address. It's what you open in the browser, like stats.example.com.")
        case .notOpenRev(let host): String(localized: "\(host) answered, but it isn't an OpenRev. Check the address, with its path if it has one.")
        case .behindSignIn(let host): String(localized: "\(host) asks for a sign-in before OpenRev. Let /api through without it, then try again.")
        case .tooOld(let version, let needed): String(localized: "This OpenRev is version \(version). The app needs \(needed) or later.")
        case .unreachable(let host): String(localized: "Couldn't reach \(host). Check the address, and that this device can open it.")
        case .offline: String(localized: "You're offline.")
        case .badCertificate(let host): String(localized: "The certificate of \(host) isn't valid, so the connection isn't safe.")
        case .notAToken: String(localized: "That isn't a token. Account tokens start with ort_ and website keys with or_.")
        case .noWebsites: String(localized: "This account has no websites yet. Add one in your OpenRev, then connect again.")
        case .tokenRefused: String(localized: "OpenRev doesn't know this token. It may have been deleted.")
        case .pairingUnknown: String(localized: "This OpenRev is too old for codes. Update it, or connect with its address and a token.")
        case .pairingFailed(let message):
            message.isEmpty ? String(localized: "This code didn't work. Codes work once, for 10 minutes. Show a new one and scan it.") : message
        }
    }
}
