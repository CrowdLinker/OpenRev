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
