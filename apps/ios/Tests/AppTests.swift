import Foundation
import OpenRevKit
import SwiftUI
import Testing

@testable import OpenRev

/// What the app decides by itself, without a server.
struct AppTests {
    /// Answers with a website's totals, with revenue or without.
    private actor Server: Transport {
        var body = #"{"data":{"visitors":5,"revenue":12300}}"#
        func hideRevenue() { body = #"{"data":{"visitors":5}}"# }
        func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
            (Data(body.utf8), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }
    }

    private func until(_ done: () async -> Bool) async throws -> Bool {
        for _ in 0..<100 {
            if await done() { return true }
            try await Task.sleep(for: .milliseconds(50))
        }
        return false
    }

    /// The words themselves, as the lists of visitors and of what happened say them, for a server's clock that's ahead.
    @Test func neverSaysThatSomethingIsStillToCome() {
        let date = Formats.past(.now.addingTimeInterval(120)), english = Locale(identifier: "en_US")
        for style in [Date.RelativeFormatStyle(presentation: .numeric, unitsStyle: .narrow, locale: english), .init(presentation: .named, unitsStyle: .abbreviated, locale: english)] {
            let text = date.formatted(style)
            #expect(text.hasSuffix("ago"), "\(text)")
        }
    }

    /// Whoever may no longer see revenue has none of it left on their device: not in reports, nor in widgets.
    @Test func forgetsAmountsWithThePermission() async throws {
        let folder = URL.temporaryDirectory.appending(path: UUID().uuidString), suite = "tests-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer {
            try? FileManager.default.removeItem(at: folder)
            defaults.removePersistentDomain(forName: suite)
        }
        let server = Server()
        let store = AccountStore(folder: folder, cacheFolder: folder.appending(path: "answers"), secrets: MemorySecrets(), transport: server)
        let app = AppModel(store: store, defaults: defaults)
        let address = try #require(try ServerAddress.candidates(for: "https://example.com").first)
        let website = Website(id: "a", domain: "a.example", name: "A", timeZone: .gmt, currency: "USD")
        let added = try app.add(Account(address: address, kind: .person, websites: [website]), token: "ort_test")
        let site = try #require(added)

        let read = Endpoint<Metrics>.overview(site.scope(.last7Days))
        app.learned(try await site.client.load(read).value, about: site)
        #expect(app.seesRevenue(site))
        #expect(await site.client.saved(read)?.value.revenue == 12300)
        await store.save(Glance(date: .now, visitors: 5, revenue: 12300), of: website, in: site.account)

        await server.hideRevenue()
        // Another report says so first: the saved one still has the amount.
        app.learned(try await site.client.load(.overview(site.scope(.today))).value, about: site)
        #expect(!app.seesRevenue(site))
        #expect(try await until { await site.client.saved(read) == nil })
        #expect(try await until { await store.glance(at: website, of: site.account)?.revenue == nil })
        // After a restart too.
        #expect(!AppModel(store: store, defaults: defaults).seesRevenue(site))
    }

    /// Which decided tests somebody has opened goes with the OpenRev they're from.
    @Test func forgetsOpenedTests() async throws {
        let folder = URL.temporaryDirectory.appending(path: UUID().uuidString), suite = "tests-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer {
            try? FileManager.default.removeItem(at: folder)
            defaults.removePersistentDomain(forName: suite)
        }
        let store = AccountStore(folder: folder, cacheFolder: folder.appending(path: "answers"), secrets: MemorySecrets(), transport: Server())
        let app = AppModel(store: store, defaults: defaults)
        let site = try #require(app.addDemo())
        let tests = try await site.client.load(.tests(websiteID: site.websiteID)).value.items
        let test = try #require(tests.first { $0.isNews() })
        app.opened(test, in: site)
        #expect(app.hasOpened(test, in: site))
        #expect(AppModel(store: store, defaults: defaults).hasOpened(test, in: site))
        app.remove(site.account)
        #expect(!app.hasOpened(test, in: site))
        #expect(defaults.stringArray(forKey: "openedTests") == [])
    }

    /// The menu ticks what the charts show, also when the server chose something that isn't offered.
    @Test func periodMenuFollowsTheServer() {
        let settings = ReportSettings(period: .last30Days)
        func expect(_ offered: [Granularity], _ shown: Granularity, _ place: SourceLocation = #_sourceLocation) {
            let steps = settings.steps(in: .gmt)
            #expect(steps.offered == offered, sourceLocation: place)
            #expect(steps.shown == shown, sourceLocation: place)
        }
        expect([.day, .week], .day)
        settings.shown = .week
        expect([.day, .week], .week)
        settings.shown = .month
        expect([.day, .week, .month], .month)
        // A new choice counts until its answer is there.
        settings.granularity = .week
        expect([.day, .week], .week)
        settings.choose(.today)
        expect([.hour], .hour)
    }

    @Test func refundsHaveNoMinus() throws {
        func title(_ json: String) throws -> String {
            try JSONDecoder().decode(Payment.self, from: Data(json.utf8)).title(Formats(locale: Locale(identifier: "en_US")), currency: "USD")
        }
        #expect(try title(#"{"id":"1","ts":0,"type":"refund","revenue":-4900}"#) == "Refunded $49")
        #expect(try title(#"{"id":"2","ts":0,"type":"new","revenue":4950}"#) == "Paid $49.50")
        #expect(try title(#"{"id":"3","ts":0,"type":"renewal","revenue":4900,"revenue_currency":"EUR"}"#) == "Renewed for €49")
    }

    /// A long journey starts with its newest visits, and a visit without steps still takes a line.
    @Test func shortensAJourney() {
        func visit(_ id: String, steps: Int) -> VisitorScreen.Visit {
            let moments = (0..<steps).map { VisitorScreen.Moment(id: "\(id)\($0)", date: .now, symbol: "doc.text", color: .secondary, title: "/") }
            return .init(id: id, date: .now, origin: nil, duration: 0, moments: moments)
        }
        let visits = [visit("a", steps: 3), visit("b", steps: 0), visit("c", steps: 5), visit("d", steps: 1)]
        #expect(VisitorScreen.newest(visits, lines: 6).map(\.moments.count) == [3, 0, 2])
        #expect(VisitorScreen.newest(visits, lines: 4).map(\.id) == ["a", "b"])
        #expect(VisitorScreen.newest(visits, lines: 80).map(\.moments.count) == [3, 0, 5, 1])
        #expect(VisitorScreen.newest([], lines: 80).isEmpty)
    }

    // MARK: Widgets

    private func picture(_ glance: Glance, _ figure: GlanceFigure, isLocked: Bool) throws -> Data {
        let view = GlanceView(content: .figures(glance, name: "Lumen", currency: "USD"), figure: figure, family: .systemLarge, date: glance.date)
            .redacted(reason: isLocked ? .privacy : [])
            .environment(\.locale, Locale(identifier: "en_US"))
            .frame(width: 321, height: 324).background(.white)
        return try #require(ImageRenderer(content: view).uiImage?.pngData())
    }

    /// On a locked device a widget looks the same whatever the amounts are: nobody can read them, the conversion rate included.
    @Test(arguments: [GlanceFigure.revenue, .visitors]) func lockedWidgetsHideMoney(_ figure: GlanceFigure) throws {
        func glance(rate: Double, perVisitor: Double) -> Glance {
            Glance(date: Date(timeIntervalSince1970: 1_790_000_000), visitors: 1284, visitorsBefore: 1140, revenue: 214_300, revenueBefore: 187_600, conversionRate: rate, revenuePerVisitor: perVisitor)
        }
        // As many digits, so what covers them is as wide.
        let one = glance(rate: 0.021, perVisitor: 167), other = glance(rate: 0.087, perVisitor: 984)
        #expect(try picture(one, figure, isLocked: false) != picture(other, figure, isLocked: false))
        #expect(try picture(one, figure, isLocked: true) == picture(other, figure, isLocked: true))
    }
}
