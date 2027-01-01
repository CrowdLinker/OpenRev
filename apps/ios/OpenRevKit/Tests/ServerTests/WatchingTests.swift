import Foundation
import Testing
@testable import OpenRevKit

/// Recordings, heatmaps and sections as a real OpenRev answers, whose made-up visits weren't recorded.
@Suite(.enabled(if: TestServer.isRunning), .serialized)
struct WatchingServerTests {
    let server: TestServer
    init() throws { server = try TestServer.read() }
    private var scope: Scope { Scope(websiteID: "demo-lumen", period: .last30Days) }

    /// A device that wasn't allowed to is told why, in the server's words. The app shows them as they are.
    @Test func needsTheRight() async throws {
        let client = Client(address: try server.address(), token: server.ownerToken)
        func refusal(_ ask: () async throws -> Void) async -> String {
            do { try await ask() } catch { if case .notAllowed(let message)? = error as? LoadProblem { return message } }
            return ""
        }
        #expect(await refusal { _ = try await client.load(.recordings(scope)) }.count > 20)
        #expect(await refusal { _ = try await client.watch(heatmap: JSONDecoder().decode(HeatmapPages.Page.self, from: Data(#"{"path":"/"}"#.utf8)), device: .mobile, scope) }.count > 20)
        #expect(await refusal { _ = try await client.watch(recording: "any", websiteID: "demo-lumen") }.count > 20)
    }

    @Test func readsThemWithTheRight() async throws {
        let code = try #require(try await server.dashboard("POST", "/api/account/pairing", ["rights": ["recordings"]])["code"] as? String)
        let address = try server.address()
        let client = Client(address: address, token: try await Connector().pair(at: address, code: code, device: "Test phone"))
        for device in VisitDevice.allCases { #expect(try await client.load(.recordings(scope, show: .all, device: device)).value.items.isEmpty) }
        #expect(try await client.load(.heatmapPages(scope)).value.pages.isEmpty)
        try await client.signOut()
    }

    /// Most servers bring no sections, and then the app shows no place for them.
    @Test func hasNoSections() async throws {
        let client = Client(address: try server.address(), token: server.ownerToken)
        do { #expect(try await client.load(.sections(websiteID: "demo-lumen")).value.items.isEmpty) } catch { #expect({ if case .notFound? = error as? LoadProblem { true } else { false } }()) }
    }
}
