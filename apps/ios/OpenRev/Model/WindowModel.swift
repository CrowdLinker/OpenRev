import Foundation
import Observation
import OpenRevKit
import SwiftUI

/// A tab, or a screen behind "More". Where there's a sidebar it lists the latter too, and "More" isn't there.
enum AppSection: String, CaseIterable, Identifiable, Hashable {
    case today, reports, revenue, visitors, more
    case health, speed
    case recordings, heatmaps, tests, funnels, forms
    case searches, social, crawlers
    /// A section that the server brings along: `WindowModel.server` says which.
    case server
    var id: String { rawValue }

    static let tabs: [AppSection] = [.today, .reports, .revenue, .visitors, .more]
    /// Behind "More".
    var isPlace: Bool { !Self.tabs.contains(self) }
    /// What the iPad's keyboard can go to.
    static let places: [AppSection] = allCases.filter { $0 != .more && $0 != .server }

    var title: LocalizedStringResource {
        switch self {
        case .today: "Today"
        case .reports: "Reports"
        case .revenue: "Revenue"
        case .visitors: "Visitors"
        case .more: "More"
        case .health: "Health"
        case .speed: "Speed"
        case .recordings: "Recordings"
        case .heatmaps: "Heatmaps"
        case .tests: "Tests"
        case .funnels: "Funnels"
        case .forms: "Forms"
        case .searches: "Searches"
        case .social: "Social"
        case .crawlers: "Crawlers"
        case .server: "From your OpenRev"
        }
    }

    var symbol: String {
        switch self {
        case .today: "sun.max"
        case .reports: "chart.bar.xaxis"
        case .revenue: "banknote"
        case .visitors: "person.2"
        case .more: "ellipsis.circle"
        case .health: "stethoscope"
        case .speed: "gauge.with.needle"
        case .recordings: "play.rectangle"
        case .heatmaps: "cursorarrow.rays"
        case .tests: "flask"
        case .funnels: "line.3.horizontal.decrease"
        case .forms: "list.clipboard"
        case .searches: "magnifyingglass"
        case .social: "bubble.left.and.bubble.right"
        case .crawlers: "sparkles"
        case .server: "square.stack"
        }
    }
}

/// The headings of what's behind "More".
enum PlaceGroup: String, CaseIterable, Identifiable {
    case website, visitors, found
    var id: String { rawValue }

    var title: LocalizedStringResource {
        switch self {
        case .website: "Your website"
        case .visitors: "What visitors do"
        case .found: "How they find you"
        }
    }

    var places: [AppSection] {
        switch self {
        case .website: [.health, .speed]
        case .visitors: [.recordings, .heatmaps, .tests, .funnels, .forms]
        case .found: [.searches, .social, .crawlers]
        }
    }
}

/// Where a tap leads.
enum Route: Hashable {
    /// The same reports, for visits with these filters.
    case segment([Filter])
    case breakdown(ReportDimension, [Filter])
    case funnel(Funnel, [Filter])
    case payments([Filter])
    case visitor(id: String, name: String)
    /// A screen behind "More".
    case place(AppSection)
    /// Everything that needs somebody.
    case attention
    case test(key: String, name: String)
    case form(id: String, name: String)
    case profit, retention, failedPayments, traced
    case aiPages
    case noteEffect(OpenRevKit.Note)
    /// One visitor's.
    case recordings(visitor: String, name: String)
    case recording(id: String, name: String)
    case heatmap(HeatmapPages.Page)
    /// A page of a section that the server brings along.
    case section(SectionPath, title: String)
}

/// The period and filters of a stack of screens.
@Observable final class ReportSettings {
    var period: Period
    var filters: [Filter] = []
    /// Nil for what suits the period.
    var granularity: Granularity? { didSet { shown = nil } }
    /// What the server chose, or fell back to, for the charts on screen.
    var shown: Granularity?

    init(period: Period) { self.period = period }

    func choose(_ period: Period) {
        self.period = period
        granularity = nil
    }

    /// The steps to choose from, and the one the charts have.
    func steps(in timeZone: TimeZone) -> (offered: [Granularity], shown: Granularity) {
        let offered = period.granularities(timeZone: timeZone)
        let shown = shown ?? granularity ?? offered[0]
        return (offered.contains(shown) ? offered : offered + [shown], shown)
    }

    /// The filters that apply everywhere, and those that led to a screen. None twice: the server counts them.
    func filters(with route: [Filter]) -> [Filter] { filters + route.filter { !filters.contains($0) } }
}

/// What one window shows. On iPad there can be several.
@Observable final class WindowModel {
    var siteID: String?
    var section: AppSection = .today
    var paths: [AppSection: [Route]] = [:]
    /// The server's section that's open when `section` is `.server`.
    private(set) var server: ServerSection?
    /// What the Today screen leads to starts with today. The other sections share their period.
    let today = ReportSettings(period: .today)
    let reports = ReportSettings(period: .last30Days)
    var sheet: Sheet?
    /// Counts how often someone asked for fresh figures.
    private(set) var refreshes = 0
    var isSearching = false

    enum Sheet: Identifiable {
        case websites, settings, connect, scan, pair(PairingLink)
        var id: String {
            switch self {
            case .websites: "websites"
            case .settings: "settings"
            case .connect: "connect"
            case .scan: "scan"
            case .pair(let link): link.id
            }
        }
    }

    func settings(for section: AppSection) -> ReportSettings { section == .today ? today : reports }

    func open(_ site: Site) {
        guard siteID != site.id else { return }
        siteID = site.id
        if section == .server { section = .today }
        server = nil
        // Filters and screens belong to the website they were made for.
        paths = [:]
        today.filters = []
        reports.filters = []
    }

    func open(_ section: ServerSection, path: [Route] = []) {
        if server?.id != section.id || !path.isEmpty { paths[.server] = path }
        server = section
        self.section = .server
    }

    func refresh() { refreshes += 1 }

    /// Pulling to refresh shows its spinner a moment; the screens show the rest themselves.
    func pulled() async {
        refresh()
        try? await Task.sleep(for: .milliseconds(700))
    }
}

extension EnvironmentValues {
    @Entry var site: Site = .placeholder
    /// The currency of the answer that's shown. The website's own can have changed since the app last asked.
    @Entry var currency: String?
    @Entry var formats = Formats()
}

extension FocusedValues {
    @Entry var window: WindowModel?
}
