#if DEBUG
import Foundation
import OpenRevKit
import SwiftUI
import WidgetKit

/// How UI tests start the app: with nothing saved, and already connected when they aren't about connecting.
enum Testing {
    static var look: ColorScheme? { ProcessInfo.processInfo.environment["LOOK"].map { $0 == "dark" ? .dark : .light } }

    static func model() -> AppModel? {
        let environment = ProcessInfo.processInfo.environment
        guard ProcessInfo.processInfo.arguments.contains("-ui-testing") else { return nil }
        if environment["LIVE"] != nil { return connected(AppModel(store: .live(), defaults: .standard), environment) }
        let folder = URL.temporaryDirectory.appending(path: "ui-testing")
        if environment["KEEP"] == nil { try? FileManager.default.removeItem(at: folder) }
        let defaults = UserDefaults(suiteName: "ui-testing")!
        if environment["KEEP"] == nil { defaults.removePersistentDomain(forName: "ui-testing") }
        let store = AccountStore(folder: folder, cacheFolder: folder.appending(path: "answers"), secrets: Keychain(group: AccountStore.group),
            transport: environment["BROKEN"] == nil ? NetworkTransport() : Broken())
        return connected(AppModel(store: store, defaults: defaults), environment)
    }

    private static func connected(_ app: AppModel, _ environment: [String: String]) -> AppModel {
        if environment["DEMO"] != nil { app.addDemo() }
        if let url = environment["SERVER_URL"], let token = environment["SERVER_TOKEN"], let sites = environment["SERVER_SITES"],
            let address = try? ServerAddress.candidates(for: url).first, let websites = try? JSONDecoder().decode([Website].self, from: Data(sites.utf8)) {
            _ = try? app.add(Account(address: address, kind: token.hasPrefix("ort_") ? .person : .website, websites: websites), token: token)
        }
        return app
    }

    static var showsWidgets: Bool { ProcessInfo.processInfo.environment["WIDGETS"] != nil }

    /// A network without a connection.
    nonisolated private struct Broken: Transport {
        func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) { throw URLError(.notConnectedToInternet) }
    }
}

/// The widgets at their real sizes, for looking at them: the home screen can't show them all.
struct WidgetGallery: View {
    @Environment(AppModel.self) private var app
    @State private var glance: Glance?

    var body: some View {
        ScrollView {
            VStack(spacing: 14) {
                if let site = app.sites.first, let glance {
                    let content = GlanceContent.figures(glance, name: site.website.name, currency: site.currency)
                    HStack(spacing: 14) {
                        widget(content, .revenue, .systemSmall, 148, 148)
                        widget(content, .visitors, .systemSmall, 148, 148)
                    }
                    widget(content, .revenue, .systemMedium, 321, 148)
                    widget(content, .revenue, .systemLarge, 321, 324)
                    HStack(spacing: 14) {
                        widget(content, .revenue, .accessoryCircular, 72, 72)
                        widget(content, .visitors, .accessoryCircular, 72, 72)
                        widget(content, .revenue, .accessoryRectangular, 160, 72)
                    }
                    HStack(spacing: 14) {
                        widget(.message("The server doesn't answer.", symbol: "exclamationmark.icloud"), .revenue, .systemSmall, 148, 148)
                        widget(old(glance, site), .revenue, .systemSmall, 148, 148)
                    }
                    widget(content, .revenue, .accessoryInline, 300, 24)
                }
            }
            .padding(.vertical, 20).frame(maxWidth: .infinity)
        }
        .background(Color(.systemGray4))
        .preferredColorScheme(Testing.look)
        .accessibilityIdentifier(glance == nil ? "loading" : "widgets")
        .task { if let site = app.sites.first { glance = try? await Glance.load(site.client, websiteID: site.websiteID) } }
    }

    private func old(_ glance: Glance, _ site: Site) -> GlanceContent {
        var old = glance
        old.date = .now.addingTimeInterval(-7200)
        return .figures(old, name: site.website.name, currency: site.currency)
    }

    private func widget(_ content: GlanceContent, _ figure: GlanceFigure, _ family: WidgetFamily, _ width: CGFloat, _ height: CGFloat) -> some View {
        let isLarge = [.systemSmall, .systemMedium, .systemLarge].contains(family)
        return GlanceView(content: content, figure: figure, family: family)
            .padding(isLarge ? 16 : 0)
            .frame(width: width, height: height)
            .background(isLarge ? Color(.secondarySystemGroupedBackground) : .clear, in: .rect(cornerRadius: 22, style: .continuous))
            .clipped()
    }
}
#endif
