import AppIntents
import OpenRevKit

/// A website to choose in a widget's settings, in Shortcuts or by asking Siri.
nonisolated struct SiteEntity: AppEntity {
    static let typeDisplayRepresentation: TypeDisplayRepresentation = "Website"
    static let defaultQuery = SiteQuery()

    let id: String
    let name: String
    let server: String

    /// What a widget or shortcut was set to before its account was disconnected. It must not become another website.
    init(missing id: String) {
        self.id = id
        name = String(localized: "No longer connected")
        server = ""
    }

    init(_ site: Site) {
        id = site.id
        name = site.website.name
        server = site.account.kind == .demo ? String(localized: "Demo") : site.account.address.displayName
    }

    var displayRepresentation: DisplayRepresentation { DisplayRepresentation(title: "\(name)", subtitle: "\(server)") }
}

nonisolated struct SiteQuery: EntityStringQuery {
    private func all() -> [SiteEntity] { AccountStore.live().sites().map(SiteEntity.init) }

    func entities(for ids: [String]) async throws -> [SiteEntity] {
        let all = all()
        return ids.map { id in all.first { $0.id == id } ?? SiteEntity(missing: id) }
    }
    func entities(matching text: String) async throws -> [SiteEntity] { all().filter { $0.name.localizedStandardContains(text) || $0.server.localizedStandardContains(text) } }
    func suggestedEntities() async throws -> [SiteEntity] { all() }
    func defaultResult() async -> SiteEntity? {
        let store = AccountStore.live()
        return store.usual(of: store.sites()).map(SiteEntity.init)
    }
}

nonisolated enum GlanceFigure: String, AppEnum {
    case revenue, visitors

    static let typeDisplayRepresentation: TypeDisplayRepresentation = "Figure"
    static let caseDisplayRepresentations: [GlanceFigure: DisplayRepresentation] = [.revenue: "Revenue", .visitors: "Visitors"]
}

struct ChooseWebsite: WidgetConfigurationIntent {
    static let title: LocalizedStringResource = "Choose a website"
    static let description = IntentDescription("Which website the widget shows, and its main figure.")

    @Parameter(title: "Website") var website: SiteEntity?
    @Parameter(title: "Main figure", default: .revenue) var figure: GlanceFigure
}
