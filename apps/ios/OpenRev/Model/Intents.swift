import AppIntents
import Foundation
import Observation
import OpenRevKit

/// Where Siri, Shortcuts or Spotlight asked the app to go.
@Observable final class Destination {
    static let shared = Destination()
    var site: String?
}

struct OpenWebsite: AppIntent {
    static let title: LocalizedStringResource = "Open website"
    static let description = IntentDescription("Opens a website's figures in OpenRev.")
    static let openAppWhenRun = true

    @Parameter(title: "Website") var website: SiteEntity

    static var parameterSummary: some ParameterSummary { Summary("Open \(\.$website)") }

    @MainActor func perform() async throws -> some IntentResult {
        Destination.shared.site = website.id
        return .result()
    }
}

nonisolated enum FigurePeriod: String, AppEnum {
    case today, yesterday, last7Days, last30Days

    static let typeDisplayRepresentation: TypeDisplayRepresentation = "Period"
    static let caseDisplayRepresentations: [FigurePeriod: DisplayRepresentation] = [
        .today: "Today", .yesterday: "Yesterday", .last7Days: "Last 7 days", .last30Days: "Last 30 days",
    ]

    var period: Period {
        switch self {
        case .today: .today
        case .yesterday: .yesterday
        case .last7Days: .last7Days
        case .last30Days: .last30Days
        }
    }
}

nonisolated enum IntentProblem: Error, CustomLocalizedStringResourceConvertible {
    case notConnected, gone, noRevenue
    case load(String)

    var localizedStringResource: LocalizedStringResource {
        switch self {
        case .notConnected: "Connect an OpenRev in the app first."
        case .gone: "This website is no longer connected. Choose another one."
        case .noRevenue: "Your account can't see this website's revenue."
        case .load(let text): "\(text)"
        }
    }
}

/// Reads a website's totals for an intent.
@MainActor private func totals(_ website: SiteEntity?, _ period: FigurePeriod) async throws -> (Site, Metrics, currency: String) {
    let store = AccountStore.live(transport: NetworkTransport(timeout: 20))
    let sites = store.sites()
    guard let usual = store.usual(of: sites) else { throw IntentProblem.notConnected }
    var site = usual
    if let website {
        guard let chosen = sites.first(where: { $0.id == website.id }) else { throw IntentProblem.gone }
        site = chosen
    }
    do {
        let report = try await site.client.load(.overview(site.scope(period.period))).report
        return (site, report.data, report.currency ?? site.currency)
    } catch let problem as LoadProblem {
        throw IntentProblem.load(problem.title)
    }
}

struct GetRevenue: AppIntent {
    static let title: LocalizedStringResource = "Get revenue"
    static let description = IntentDescription("How much a website made in a period.")
    /// Not for whoever picks up a locked phone.
    static let authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication

    @Parameter(title: "Website") var website: SiteEntity?
    @Parameter(title: "Period", default: .today) var period: FigurePeriod

    static var parameterSummary: some ParameterSummary { Summary("Get the revenue of \(\.$website) for \(\.$period)") }

    @MainActor func perform() async throws -> some IntentResult & ReturnsValue<IntentCurrencyAmount> & ProvidesDialog {
        let (site, metrics, currency) = try await totals(website, period)
        guard let revenue = metrics.revenue else { throw IntentProblem.noRevenue }
        let formats = Formats()
        let amount = IntentCurrencyAmount(amount: Formats.majorDecimal(revenue, currency), currencyCode: currency)
        return .result(
            value: amount,
            dialog: "\(site.website.name), \(period.period.title): \(formats.money(revenue, currency, .regular)) from \(Phrase.visitors(metrics.visitors, formats, compact: false)).")
    }
}

struct GetVisitors: AppIntent {
    static let title: LocalizedStringResource = "Get visitors"
    static let description = IntentDescription("How many people visited a website in a period.")
    /// Not for whoever picks up a locked phone.
    static let authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication

    @Parameter(title: "Website") var website: SiteEntity?
    @Parameter(title: "Period", default: .today) var period: FigurePeriod

    static var parameterSummary: some ParameterSummary { Summary("Get the visitors of \(\.$website) for \(\.$period)") }

    @MainActor func perform() async throws -> some IntentResult & ReturnsValue<Int> & ProvidesDialog {
        let (site, metrics, _) = try await totals(website, period)
        return .result(value: metrics.visitors, dialog: "\(site.website.name), \(period.period.title): \(Phrase.visitors(metrics.visitors, Formats(), compact: false)).")
    }
}

nonisolated struct OpenRevShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: GetRevenue(), phrases: ["Get my revenue from \(.applicationName)", "How much did I make in \(.applicationName)", "\(.applicationName) revenue"],
            shortTitle: "Revenue today", systemImageName: "banknote")
        AppShortcut(
            intent: GetVisitors(), phrases: ["Get my visitors from \(.applicationName)", "How many visitors in \(.applicationName)", "\(.applicationName) visitors"],
            shortTitle: "Visitors today", systemImageName: "person.2")
    }
}
