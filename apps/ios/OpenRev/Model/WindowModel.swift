import Foundation
import Observation
import OpenRevKit
import SwiftUI

enum AppSection: String, CaseIterable, Identifiable, Hashable {
    case today, reports, revenue, visitors
    var id: String { rawValue }

    var title: LocalizedStringResource {
        switch self {
        case .today: "Today"
        case .reports: "Reports"
        case .revenue: "Revenue"
        case .visitors: "Visitors"
        }
    }

    var symbol: String {
        switch self {
        case .today: "sun.max"
        case .reports: "chart.bar.xaxis"
        case .revenue: "banknote"
        case .visitors: "person.2"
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
}

/// The period and filters of a stack of screens.
@Observable final class ReportSettings {
    var period: Period
    var filters: [Filter] = []
    /// Nil for what suits the period.
    var granularity: Granularity?

    init(period: Period) { self.period = period }

    func choose(_ period: Period) {
        self.period = period
        granularity = nil
    }
}

/// What one window shows. On iPad there can be several.
@Observable final class WindowModel {
    var siteID: String?
    var section: AppSection = .today
    var paths: [AppSection: [Route]] = [:]
    /// What the Today screen leads to starts with today. The other sections share their period.
    let today = ReportSettings(period: .today)
    let reports = ReportSettings(period: .last30Days)
    var sheet: Sheet?
    /// Counts how often someone asked for fresh figures.
    private(set) var refreshes = 0
    var isSearching = false

    enum Sheet: Identifiable {
        case websites, settings, connect, pair(PairingLink)
        var id: String {
            switch self {
            case .websites: "websites"
            case .settings: "settings"
            case .connect: "connect"
            case .pair(let link): link.id
            }
        }
    }

    func settings(for section: AppSection) -> ReportSettings { section == .today ? today : reports }

    func path(_ section: AppSection) -> Binding<[Route]> {
        Binding { self.paths[section] ?? [] } set: { self.paths[section] = $0 }
    }

    func open(_ site: Site) {
        guard siteID != site.id else { return }
        siteID = site.id
        // Filters and screens belong to the website they were made for.
        paths = [:]
        today.filters = []
        reports.filters = []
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
    @Entry var formats = Formats()
}

extension FocusedValues {
    @Entry var window: WindowModel?
}
