#if DEBUG
import Foundation
import OpenRevKit
import SwiftUI
import WidgetKit

/// How UI tests start the app: with nothing saved, and already connected when they aren't about connecting.
enum UITesting {
    static var look: ColorScheme? { ProcessInfo.processInfo.environment["LOOK"].map { $0 == "dark" ? .dark : .light } }

    static func model() -> AppModel? {
        let environment = ProcessInfo.processInfo.environment
        guard ProcessInfo.processInfo.arguments.contains("-ui-testing") else { return nil }
        if environment["LIVE"] != nil { return connected(AppModel(store: .live(), defaults: .standard), environment) }
        let folder = URL.temporaryDirectory.appending(path: "ui-testing")
        if environment["KEEP"] == nil { try? FileManager.default.removeItem(at: folder) }
        let defaults = UserDefaults(suiteName: "ui-testing")!
        if environment["KEEP"] == nil { defaults.removePersistentDomain(forName: "ui-testing") }
        let transport: any Transport = if environment["SECTIONS"] != nil { Sections() } else if environment["BROKEN"] != nil { Broken() } else if environment["BUSY"] != nil { Busy() } else if environment["WEEKS"] != nil { Weeks() } else if environment["TOTALS"] != nil { Totals() } else { NetworkTransport() }
        let store = AccountStore(folder: folder, cacheFolder: folder.appending(path: "answers"), secrets: Keychain(group: AccountStore.group),
            transport: transport)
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

    /// iPadOS brings back what a window showed last, which another test left there.
    static var startsFresh: Bool {
        let process = ProcessInfo.processInfo
        return process.arguments.contains("-ui-testing") && process.environment["KEEP"] == nil
    }

    static var showsWidgets: Bool { ProcessInfo.processInfo.environment["WIDGETS"] != nil }

    /// As many filters as the server takes. They leave out pages that don't exist, so the reports stay the same.
    static func prepare(_ window: WindowModel) {
        guard ProcessInfo.processInfo.environment["FILTERS"] != nil, window.reports.filters.isEmpty else { return }
        window.reports.filters = (0..<Scope.maximumFilters).map { Filter(.page, .isNot, ["/not-there-\($0)"]) }
    }

    /// What the scanner finds: simulators have no camera.
    static var camera: ScannerScreen.Camera? {
        switch ProcessInfo.processInfo.environment["CAMERA"] {
        case "refused": .refused
        case "ready": .ready
        default: nil
        }
    }

    /// A server that answers charts in larger steps than asked for, as it does for long periods.
    nonisolated private struct Weeks: Transport {
        func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
            var request = request
            if let url = request.url, url.path().hasSuffix("analytics/timeseries"), var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) {
                parts.queryItems = (parts.queryItems ?? []).filter { $0.name != "interval" } + [URLQueryItem(name: "interval", value: "week")]
                request.url = parts.url
            }
            return try await NetworkTransport().send(request)
        }
    }

    /// A server that keeps only daily totals of older days, as OpenRev does with a limit for its raw rows.
    nonisolated private struct Totals: Transport {
        func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
            let (data, response) = try await NetworkTransport().send(request)
            guard let url = request.url, var answer = try? JSONSerialization.jsonObject(with: data) as? [String: Any], var range = answer["range"] as? [String: Any] else { return (data, response) }
            if url.path().hasSuffix("visitors") || url.query()?.contains("filter") == true { range["limitedFrom"] = "2026-12-01" } else { range["estimated"] = true }
            answer["range"] = range
            return (try JSONSerialization.data(withJSONObject: answer), response)
        }
    }

    /// A server whose database gives up on one report: recurring revenue by channel.
    nonisolated private struct Busy: Transport {
        func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
            guard let url = request.url, url.path().hasSuffix("mrr/breakdown"), url.query()?.contains("group=channel") == true else { return try await NetworkTransport().send(request) }
            let body = #"{"status":"error","error":{"code":503,"message":"The database is busy. Try again in a moment."}}"#
            return (Data(body.utf8), HTTPURLResponse(url: url, statusCode: 503, httpVersion: nil, headerFields: ["Retry-After": "30"])!)
        }
    }

    /// A server that brings sections along: one of every kind of block, and things the app must leave out.
    nonisolated private struct Sections: Transport {
        func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
            guard let url = request.url, let range = url.path().range(of: "/api/v1/sections") else { return try await NetworkTransport().send(request) }
            func answer(_ status: Int, _ body: String) -> (Data, HTTPURLResponse) { (Data(body.utf8), HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil)!) }
            switch (request.httpMethod ?? "GET", url.path()[range.upperBound...]) {
            case ("GET", ""):
                return answer(200, """
                    {"status":"success","data":[{"id":"garden","title":"Garden","to":"/garden","icon":"bulb","badge":2,
                    "today":{"type":"card","tone":"needs","label":"Ready","title":"Water the tomatoes","text":"It hasn't rained for four days.","to":"/garden","button":"Look"}},
                    {"id":"out","title":"Elsewhere","to":"https://example.com/"}]}
                    """)
            case ("GET", "/garden"):
                return answer(200, """
                    {"status":"success","data":{"title":"Garden","blocks":[
                    {"type":"card","tone":"needs","label":"Ready","title":"Water the tomatoes","text":"It hasn't rained for four days."},
                    {"type":"actions","items":[{"to":"/garden/water","label":"Mark as watered","style":"main","fields":[{"name":"litres","type":"text","label":"How many litres?","value":"5"},{"name":"day","type":"date","label":"Day"},
                    {"name":"who","type":"choice","label":"Who did it?","options":[{"value":"me","label":"I did","hint":"With the can"},{"value":"rain","label":"The rain"}]},{"name":"again","type":"switch","label":"Remind me again","value":"on"}]},
                    {"to":"/garden/dig","label":"Dig it up","style":"danger"},{"to":"/garden/fly","label":"Can't be shown","fields":[{"name":"x","type":"hologram","label":"X"}]}]},
                    {"type":"heading","text":"This summer"},{"type":"numbers","items":[{"label":"Tomatoes","value":"48"},{"label":"Cucumbers","value":"12"},{"label":"Days with sun","value":"31"}]},
                    {"type":"text","text":"Most came from the bed by the wall. https://example.com/ and <b>this</b> are only text."},{"type":"hologram","text":"Not shown"},
                    {"type":"heading","text":"What to do next"},{"type":"list","numbered":true,"items":["Tie up the long ones","Pick what's red","Leave the green ones a few more days"]},
                    {"type":"copy","label":"For the neighbours","text":"There are more tomatoes than we can eat. Take some."},
                    {"type":"heading","text":"Beds"},{"type":"rows","items":[{"title":"By the wall","text":"12 plants","label":{"text":"Dry","tone":"bad"},"to":"/garden/wall"},{"title":"In the middle","text":"8 plants","label":{"text":"Fine","tone":"good"},"to":"/garden/wall"}]},
                    {"type":"picture","src":"/garden/plan.png","width":400,"height":800,"label":"The plan of the garden","show":{"x":0,"y":200,"width":400,"height":300},"mark":{"x":60,"y":260,"width":120,"height":80}}]}}
                    """)
            case ("GET", "/garden/wall"): return answer(200, #"{"status":"success","data":{"title":"By the wall","blocks":[{"type":"text","style":"quiet","text":"Twelve plants, all of them tomatoes."}]}}"#)
            case ("GET", "/garden/plan.png"):
                let plan = await MainActor.run {
                    UIGraphicsImageRenderer(size: CGSize(width: 200, height: 400)).pngData { page in
                        UIColor.systemGreen.withAlphaComponent(0.3).setFill()
                        page.fill(CGRect(x: 0, y: 0, width: 200, height: 400))
                        UIColor.brown.setFill()
                        page.fill(CGRect(x: 34, y: 134, width: 52, height: 32))
                        page.fill(CGRect(x: 110, y: 180, width: 60, height: 40))
                    }
                }
                return (plan, HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            case ("POST", "/garden/water"):
                let sent = request.httpBody.flatMap { try? JSONDecoder().decode([String: String].self, from: $0) } ?? [:]
                return answer(200, #"{"status":"success","data":{"message":"Noted: \#(sent["litres"] ?? "?") litres, \#(sent["who"] ?? "?"), reminder \#(sent["again"] ?? "?")."}}"#)
            case ("POST", "/garden/dig"): return answer(409, #"{"status":"error","error":{"code":409,"message":"Somebody is still eating from it."}}"#)
            default: return answer(404, #"{"status":"error","error":{"code":404,"message":"Not found"}}"#)
            }
        }
    }

    /// A network without a connection.
    nonisolated private struct Broken: Transport {
        func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) { throw URLError(.notConnectedToInternet) }
    }
}

/// A camera that sees what a test holds in front of it.
struct TestCamera: View {
    let read: (String) -> Void
    var body: some View {
        VStack(spacing: 40) {
            Button("Another code") { read("https://example.com/menu") }
            Button("The right code") { read("openrev://connect?url=http://localhost:4100&code=\(String(repeating: "ab", count: 20))") }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity).background(.gray)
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
        // As on a locked phone, where amounts must not show.
        .redacted(reason: ProcessInfo.processInfo.environment["LOCKED"] != nil ? .privacy : [])
        .background(Color(.systemGray4))
        .preferredColorScheme(UITesting.look)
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
