import AppIntents
import Foundation
import OpenRevKit
import Testing

@testable import OpenRev

/// What Siri, Shortcuts and Spotlight run, with the accounts the app has and against the server of scripts/test-server.mjs.
@Suite(.serialized) struct IntentTests {
    private static let environment = ProcessInfo.processInfo.environment
    private static let lumen = Website(id: "demo-lumen", domain: "lumen.example", name: "Lumen", timeZone: TimeZone(identifier: "America/New_York")!, currency: "USD")
    private static let fable = Website(id: "demo-fable", domain: "fableandclay.example", name: "Fable & Clay", timeZone: TimeZone(identifier: "Europe/Paris")!, currency: "EUR")
    private let store = AccountStore.live()

    /// Connects the app to `token`'s websites, as the screens for it do. Nothing may stay for the tests that come later.
    private func connect(_ token: String) throws {
        let address = try #require(try ServerAddress.candidates(for: Self.environment["OPENREV_URL"] ?? "http://localhost:4100").first)
        let account = Account(id: "intent-tests", address: address, kind: .person, websites: [Self.lumen, Self.fable])
        try store.keep(token, for: account)
        store.save([account])
        store.lastSite = nil
    }

    private func key(_ name: String) throws -> String {
        try #require(Self.environment[name].flatMap { $0.isEmpty ? nil : $0 }, "Start scripts/test-server.mjs and set TEST_RUNNER_\(name)")
    }

    private func problem(_ run: () async throws -> Void) async -> String? {
        do { try await run() } catch let problem as IntentProblem { return String(localized: problem.localizedStringResource) } catch { return "\(error)" }
        return nil
    }

    @Test func revenueAndVisitorsOfAChosenWebsite() async throws {
        defer { store.save([]) }
        try connect(key("OWNER_TOKEN"))
        let site = try #require(store.sites().last)
        #expect(site.website.id == "demo-fable")
        // Yesterday doesn't change any more.
        let expected = try await site.client.load(.overview(site.scope(.yesterday))).value

        var revenue = GetRevenue()
        revenue.website = SiteEntity(site)
        revenue.period = .yesterday
        let amount = try #require(try await revenue.perform().value)
        #expect(amount.currencyCode == "EUR")
        let made = try #require(expected.revenue)
        #expect(made > 0)
        #expect(amount.amount == Formats.majorDecimal(made, "EUR"))

        var visitors = GetVisitors()
        visitors.website = SiteEntity(site)
        visitors.period = .yesterday
        #expect(try await visitors.perform().value == expected.visitors)
        #expect(expected.visitors > 0)
    }

    /// Asked without a website: the one that was open last.
    @Test func usesTheWebsiteOpenedLast() async throws {
        defer { store.save([]) }
        try connect(key("OWNER_TOKEN"))
        var visitors = GetVisitors()
        visitors.period = .yesterday
        for site in store.sites() {
            store.lastSite = site.id
            let expected = try await site.client.load(.overview(site.scope(.yesterday))).value.visitors
            #expect(try await visitors.perform().value == expected)
        }
    }

    @Test func everyPeriodWorks() async throws {
        defer { store.save([]) }
        try connect(key("OWNER_TOKEN"))
        for period in [FigurePeriod.today, .yesterday, .last7Days, .last30Days] {
            var visitors = GetVisitors()
            visitors.period = period
            #expect(try await visitors.perform().value != nil)
        }
    }

    /// Someone who can't see revenue is told so, and not that it's zero.
    @Test func saysWhenRevenueIsHidden() async throws {
        defer { store.save([]) }
        try connect(key("VIEWER_TOKEN"))
        #expect(await problem { _ = try await GetRevenue().perform() } == "Your account can't see this website's revenue.")
        #expect(try await GetVisitors().perform().value != nil)
    }

    @Test func saysWhatIsWrong() async throws {
        defer { store.save([]) }
        store.save([])
        #expect(await problem { _ = try await GetVisitors().perform() } == "Connect an OpenRev in the app first.")

        try connect(key("OWNER_TOKEN"))
        var gone = GetVisitors()
        // A shortcut that was made for a website of another account must not answer for this one's.
        gone.website = SiteEntity(missing: "another/website")
        #expect(await problem { _ = try await gone.perform() } == "This website is no longer connected. Choose another one.")

        try connect("ort_" + String(repeating: "a", count: 48))
        let refused = await problem { _ = try await GetVisitors().perform() }
        #expect(refused == LoadProblem.signedOut.title)
    }

    /// The websites Shortcuts offers, and those it finds by what someone says.
    @Test func offersWebsites() async throws {
        defer { store.save([]) }
        try connect(key("OWNER_TOKEN"))
        let query = SiteQuery()
        #expect(try await query.suggestedEntities().map(\.name) == ["Lumen", "Fable & Clay"])
        #expect(try await query.entities(matching: "fable").map(\.name) == ["Fable & Clay"])
        #expect(await query.defaultResult()?.name == "Lumen")
        let ids = ["intent-tests/demo-fable", "gone"]
        let found = try await query.entities(for: ids)
        #expect(found.map(\.id) == ids)
        #expect(found.map(\.name) == ["Fable & Clay", "No longer connected"])
    }

    @Test func opensAWebsite() async throws {
        defer { store.save([]) }
        try connect(key("OWNER_TOKEN"))
        var open = OpenWebsite()
        let site = try #require(store.sites().last)
        open.website = SiteEntity(site)
        _ = try await open.perform()
        // The app that these tests run in has no such account, so it may have looked and gone on already.
        #expect([nil, "intent-tests/demo-fable"].contains(Destination.shared.site))
        Destination.shared.site = nil
    }
}
