import Foundation
import Testing
@testable import OpenRevKit

@Suite(.enabled(if: TestServer.isRunning), .serialized)
struct ConnectingTests {
    let server: TestServer
    let connector = Connector()
    init() throws { server = try TestServer.read() }

    @Test(arguments: ["", "/", "/demo-lumen/overview?period=7d", "/workspace", "/workspace/account"])
    func findsOpenRev(path: String) async throws {
        let info = try await connector.find(server.url + path)
        #expect(info.address.url.absoluteString == server.url + (path.hasPrefix("/workspace") ? "/workspace" : ""))
        #expect(info.version >= .oldestSupported)
    }

    @Test func saysWhenNothingAnswers() async throws {
        await #expect(throws: ConnectionProblem.unreachable(host: "localhost:1")) { try await connector.find("http://localhost:1") }
    }

    @Test func listsWebsites() async throws {
        let websites = try await connector.websites(at: try server.address(), token: server.ownerToken)
        #expect(Set(websites.map(\.id)) == ["demo-lumen", "demo-fable", "test-empty", "test-huge"])
        #expect(websites.first { $0.id == "test-huge" }?.currency == "JPY")
        #expect(try await connector.websites(at: try server.address(), token: server.websiteKey).map(\.id) == ["demo-lumen"])
        await #expect(throws: ConnectionProblem.tokenRefused) {
            try await connector.websites(at: try server.address(), token: "ort_" + String(repeating: "a", count: 48))
        }
    }

    @Test func pairsOnceAndSignsOut() async throws {
        let code = try #require(try await server.dashboard("POST", "/api/account/pairing")["code"] as? String)
        let address = try server.address("/workspace")
        let token = try await connector.pair(at: address, code: code, device: "Test phone")
        let client = Client(address: address, token: token)
        #expect(try await client.load(.websites()).value.items.count == 4)
        await #expect(throws: ConnectionProblem.self) { try await connector.pair(at: address, code: code, device: "Another phone") }
        try await client.signOut()
        await #expect(throws: LoadProblem.signedOut) { try await client.load(.websites()) }
    }

    /// An OpenRev under a path, whose people sign in through a proxy: they have no password there, and never see its login.
    @Test(arguments: ["olive", "mia"]) func worksBehindAProxysSignIn(person: String) async throws {
        for path in ["/team", "/team/", "/team/account"] { #expect(try await connector.find(server.url + path).address.url.absoluteString == server.url + "/team") }
        let code = try #require(try await server.dashboard("POST", "/team/api/account/pairing", cookie: "team=\(person)")["code"] as? String)
        let url = try #require(URL(string: "openrev://connect?url=\(server.url)/team&code=\(code)"))
        let link = try #require(PairingLink(url))
        let info = try await connector.find(link.address)
        let token = try await connector.pair(at: info.address, code: link.code, device: "Test phone")
        let website = try #require(try await connector.websites(at: info.address, token: token).first)
        #expect(website.domain == "team.example")

        let client = Client(address: info.address, token: token)
        let metrics = try await client.load(.overview(Scope(websiteID: website.id, period: .today))).value
        #expect((metrics.revenue == nil) == (person == "mia"), "Members don't see revenue unless the proxy says so")
        #expect(try await client.load(.visitors(Scope(websiteID: website.id, period: .last7Days))).value.items.isEmpty)
        func tokens() async throws -> Int { (try await server.dashboard("GET", "/team/api/account/tokens", cookie: "team=\(person)")["tokens"] as? [Any])?.count ?? -1 }
        #expect(try await tokens() == 1)
        try await client.signOut()
        #expect(try await tokens() == 0)
        await #expect(throws: LoadProblem.signedOut) { try await client.load(.websites()) }
    }

    /// An OpenRev that was deleted: it isn't OpenRev that says no, so the key and saved answers stay for now.
    @Test func aDeletedServerIsNotARefusal() async throws {
        let client = try server.client(path: "/gone")
        await #expect(throws: LoadProblem.unreachable) { try await client.load(.websites()) }
        await #expect(throws: LoadProblem.unreachable) { try await client.signOut() }
    }

    /// The server adds the currency to the figures here, and next to them elsewhere.
    @Test func everyAnswerSaysItsCurrency() async throws {
        let client = try server.client(), scope = Scope(websiteID: "test-huge", period: .last7Days)
        #expect(try await client.load(.overview(scope)).report.currency == "JPY")
        #expect(try await client.load(.timeseries(scope)).report.currency == "JPY")
        #expect(try await client.load(.payments(scope)).report.currency == "JPY")
        #expect(try await client.load(.breakdown(.source, scope)).report.currency == "JPY")
    }

    /// What the app limits itself to is what the server takes.
    @Test func filterLimits() async throws {
        let client = try server.client()
        func scope(_ filters: Int) -> Scope { Scope(websiteID: "demo-lumen", period: .last7Days, filters: (0..<filters).map { Filter(.page, .isNot, ["/\($0)"]) }) }
        _ = try await client.load(.overview(scope(Scope.maximumFilters)))
        await #expect(throws: LoadProblem.self) { try await client.load(.overview(scope(Scope.maximumFilters + 1))) }
        let pages = try await client.load(.breakdown(.page, Scope(websiteID: "demo-lumen", period: .last90Days))).value.items.map(\.value)
        try #require(pages.count >= 2)
        let first = Filter(.page, (0..<Scope.maximumValues - 1).map { "/no-\($0)" } + [pages[0]]), beyond = Filter(.page, (0..<Scope.maximumValues).map { "/no-\($0)" } + [pages[0]])
        #expect(try await client.load(.overview(Scope(websiteID: "demo-lumen", period: .last90Days, filters: [first]))).value.visitors > 0)
        #expect(try await client.load(.overview(Scope(websiteID: "demo-lumen", period: .last90Days, filters: [beyond]))).value.visitors == 0)
    }

    /// Reports about how the website is found: people without "Can see revenue" get them without money.
    @Test func discoveryWithoutRevenue() async throws {
        let scope = Scope(websiteID: "demo-lumen", period: .last90Days, filters: [Filter(.country, ["DE"])])
        let owner = try server.client(), viewer = try server.client(server.viewerToken)
        let keywords = try await owner.load(.searchKeywords(scope)).value.items
        #expect(keywords.count > 5 && keywords.contains { ($0.revenue ?? 0) > 0 })
        let seen = try await viewer.load(.searchKeywords(scope)).value.items
        #expect(seen.map(\.clicks).reduce(0, +) == keywords.map(\.clicks).reduce(0, +))
        #expect(seen.allSatisfy { ($0.revenue ?? 0) == 0 })
        let social = try await viewer.load(.social(scope)).value
        #expect(!social.posts.isEmpty && social.summary.creditedRevenue ?? 0 == 0 && social.posts.allSatisfy { ($0.revenue ?? 0) == 0 })
        #expect(try await owner.load(.social(scope)).value.summary.creditedRevenue ?? 0 > 0)
        let crawlers = try await viewer.load(.crawlers(scope)).value
        #expect(crawlers.summary.hits > 0 && crawlers.summary.revenueFromAI ?? 0 == 0)
        #expect(try await viewer.load(.notes(scope)).value.items.count >= 3)
        #expect(try await viewer.load(.goalProperties("signup", scope)).value.items.first?.key == "placement")
        // A name that has to be escaped in the address.
        let named = try await owner.load(.goalProperties("trial:pro", Scope(websiteID: "test-huge", period: .last7Days))).value.items
        #expect(named.map(\.key) == ["plan"])
        // A website without any of it.
        let empty = Scope(websiteID: "test-empty", period: .last90Days)
        #expect(try await owner.load(.searchKeywords(empty)).value.items.isEmpty)
        #expect(try await owner.load(.social(empty)).value.isEmpty)
        #expect(try await owner.load(.crawlers(empty)).value.summary.hits == 0)
        #expect(try await owner.load(.notes(empty)).value.items.isEmpty)
    }

    @Test func websiteKeyCannotSignOut() async throws {
        let client = try server.client(server.websiteKey)
        await #expect(throws: LoadProblem.self) { try await client.signOut() }
        #expect(try await client.load(.websites()).value.items.count == 1)
    }

    @Test func viewerSeesNoRevenue() async throws {
        let client = try server.client(server.viewerToken)
        let scope = Scope(websiteID: "demo-lumen", period: .last30Days)
        let overview = try await client.load(.overview(scope))
        #expect(overview.value.visitors > 1000)
        #expect(overview.value.revenue == nil && overview.report.previous?.revenue == nil)
        #expect(try await client.load(.timeseries(scope)).value.items.allSatisfy { $0.revenue == nil && $0.visitors > 0 })
        #expect(try await client.load(.breakdown(.source, scope)).value.items.allSatisfy { $0.revenue == nil })
        #expect(try await client.load(.realtime(websiteID: "demo-lumen")).value.payments == nil)
        let glance = try await Glance.load(client, websiteID: "demo-lumen")
        #expect(glance.revenue == nil && glance.revenueBefore == nil && glance.revenueToday.isEmpty && glance.revenueYesterday.isEmpty)
        #expect(glance.visitors > 0 && !glance.visitorsToday.isEmpty && glance.conversionRate == nil && glance.revenuePerVisitor == nil)
        await #expect(throws: LoadProblem.self) { try await client.load(.payments(scope)) }
        await #expect(throws: LoadProblem.self) { try await client.load(.mrr(scope)) }
        await #expect(throws: LoadProblem.self) { try await client.load(.overview(Scope(websiteID: "demo-fable", period: .today))) }
    }

    @Test func slowServerAnswers() async throws {
        let start = Date.now
        #expect(try await server.client(path: "/slow").load(.websites()).value.items.count == 4)
        #expect(Date.now.timeIntervalSince(start) > 3.5)
    }

    @Test func emptyAndHugeWebsites() async throws {
        let client = try server.client()
        let empty = Scope(websiteID: "test-empty", period: .last30Days)
        #expect(try await client.load(.overview(empty)).value.visitors == 0)
        #expect(try await client.load(.timeseries(empty)).value.items.count == 30)
        #expect(try await client.load(.breakdown(.source, empty)).value.items.isEmpty)
        #expect(try await client.load(.funnels(websiteID: "test-empty")).value.items.isEmpty)
        #expect(try await client.load(.mrr(empty)).value.summary.mrr == 0)
        let huge = try await client.load(.overview(Scope(websiteID: "test-huge", period: .last30Days))).value
        #expect(huge.visitors > 1_000_000_000)
        #expect(huge.revenue ?? 0 > 1e13)
    }

    @Test func keepsAnswers() async throws {
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let client = try server.client(cache: ResponseCache(folder: folder))
        let endpoint = Endpoint.overview(Scope(websiteID: "demo-lumen", period: .yesterday))
        #expect(await client.saved(endpoint) == nil)
        let loaded = try await client.load(endpoint)
        #expect(await client.saved(endpoint)?.value == loaded.value)
    }
}
