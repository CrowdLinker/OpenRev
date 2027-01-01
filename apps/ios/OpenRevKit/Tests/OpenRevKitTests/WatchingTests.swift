import Foundation
import Testing
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
@testable import OpenRevKit

/// Recordings and heatmaps, read from the demo.
struct WatchingTests {
    private var client: Client { NewReportTests.demo }
    private func scope(_ period: Period = .last30Days, _ website: String = "demo-lumen") -> Scope { Scope(websiteID: website, period: period) }

    private func list(_ show: RecordingShow = .all, _ device: VisitDevice? = .mobile, _ period: Period = .last30Days) async throws -> [Recording] {
        try await client.load(.recordings(scope(period), show: show, device: device)).value.items
    }

    @Test func recordings() async throws {
        let all = try await list()
        #expect(all.count == 3 && all.map(\.started) == all.map(\.started).sorted(by: >) && all.allSatisfy { $0.ended <= NewReportTests.now })
        #expect(try await list(.paid).map(\.revenue) == [4900])
        #expect(try await list(.trouble).map(\.rageClicks) == [1])
        #expect(try await list(.left).count == 1)
        #expect(try await list(.checkout).count == 2)
        #expect(try await list(.goal).count == 2)
        #expect(try await list(.all, .desktop).isEmpty)
        #expect(try await list(.all, .mobile, .last12Months).count == 3)
    }

    /// A recording's visitor is someone in the demo who did about the same, and each way leads to the other.
    @Test func recordingsBelongToVisitors() async throws {
        for recording in try await list() {
            let id = try #require(recording.visitorID)
            let profile = try await client.load(.visitor(id, websiteID: "demo-lumen")).value
            #expect(profile.visitor.displayName.isEmpty == false && (profile.payments.isEmpty == (recording.paid == false)))
            #expect(profile.sessions.contains { $0.startedAt == recording.started && $0.origin.device == "mobile" })
            #expect(try await client.load(.recordings(scope(), visitor: id)).value.items.map(\.id) == [recording.id])
        }
    }

    @Test func watchesARecording() async throws {
        let recording = try #require(try await list(.paid).first)
        let watched = try await client.watch(recording: recording.id, websiteID: "demo-lumen")
        #expect(watched.recording == nil || watched.recording?.id == recording.id)
        for part in 1...recording.parts { #expect(await watched.file("\(part)")?.prefix(2) == Data([0x1f, 0x8b]), "Gzip") }
        for name in ["0", "\(recording.parts + 1)", "picture", "../1", ""] { #expect(await watched.file(name) == nil) }
        let input = try #require(try JSONSerialization.jsonObject(with: Data(try watched.opening(isDark: true, currency: "EUR").utf8)) as? [String: Any])
        #expect(input["kind"] as? String == "recording" && input["theme"] as? String == "dark" && input["currency"] as? String == "USD")
        let data = try #require(input["data"] as? [String: Any])
        let (events, payments) = (try #require(data["events"] as? [[String: Any]]), try #require(data["payments"] as? [[String: Any]]))
        let times = (events + payments).compactMap { ($0["ts"] as? NSNumber)?.doubleValue }
        #expect(times.count == 8 && times.allSatisfy { (recording.started.timeIntervalSince1970 * 1000 - 1...recording.ended.timeIntervalSince1970 * 1000 + 1).contains($0) })
        #expect(!String(describing: input).contains(DemoTransport.token))
    }

    private func page(_ path: String, id: String? = nil) throws -> HeatmapPages.Page {
        try JSONDecoder().decode(HeatmapPages.Page.self, from: JSONSerialization.data(withJSONObject: ["path": path, "id": id as Any? ?? NSNull(), "page_views": 61]))
    }

    /// Newer servers name a page by an id, as email addresses in paths are hidden. Older ones only know the path.
    @Test func asksForAHeatmapByItsID() throws {
        func asked(_ page: HeatmapPages.Page) -> [String: String] {
            Dictionary(Endpoint<WatchedHeatmap>.heatmap(page, device: .mobile, scope()).query.compactMap { item in item.value.map { (item.name, $0) } }) { $1 }
        }
        let (one, two) = (try page("/unsubscribe/[email]", id: "aZ-_1"), try page("/unsubscribe/[email]", id: "bY-_2"))
        #expect(one.id != two.id && one.path == two.path)
        #expect(asked(one)["page"] == "aZ-_1" && asked(one)["path"] == nil && asked(one)["device"] == "mobile")
        for id in [nil, ""] {
            let old = try page("/pricing", id: id)
            #expect(old.id == "/pricing" && asked(old)["path"] == "/pricing" && asked(old)["page"] == nil)
        }
    }

    @Test func heatmaps() async throws {
        let pages = try await client.load(.heatmapPages(scope())).value
        #expect(pages.isOn && pages.pages.map(\.path) == ["/", "/pricing", "/features"])
        for page in pages.pages {
            let map = try await client.watch(heatmap: page, device: .mobile, scope())
            #expect(map.device == .mobile && map.views.values.reduce(0, +) == page.views)
            #expect(await map.file("picture")?.isEmpty == false)
            #expect(await map.file("1") == nil)
        }
        #expect(try await client.watch(heatmap: try page("/"), device: .desktop, scope()).device == .desktop)
        // Nobody looked at it there.
        let none = try await client.watch(heatmap: try page("/features"), device: .desktop, scope())
        #expect(none.device == .desktop && none.views[.desktop] == 0 && none.views[.mobile] == 410)
        #expect(await none.file("picture") == nil)
        await #expect(throws: LoadProblem.self) { try await client.watch(heatmap: try page("/../recordings"), device: nil, scope()) }
    }

    @Test func turnedOff() async throws {
        let shop = scope(.last30Days, "demo-fable")
        let recordings = try await client.load(.recordings(shop)).report
        #expect(recordings.data.items.isEmpty && recordings.isOn == false)
        let maps = try await client.load(.heatmapPages(shop)).value
        #expect(!maps.isOn && maps.pages.isEmpty)
        await #expect(throws: LoadProblem.self) { try await client.watch(recording: "demo-recording-1", websiteID: "demo-fable") }
    }

    /// They show people, so the device keeps nothing: not the lists, not what's played, not the sections of a server.
    @Test func nothingIsKept() async throws {
        let folder = URL.temporaryDirectory.appending(path: "watching-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: folder) }
        let client = Client(address: DemoTransport.address, token: DemoTransport.token, cacheID: "k", transport: DemoTransport(clock: { NewReportTests.now }), cache: ResponseCache(folder: folder))
        func files() -> [String] { (FileManager.default.enumerator(atPath: folder.path)?.allObjects as? [String] ?? []).filter { !$0.hasSuffix("/") } }
        _ = try await client.load(.recordings(scope()))
        _ = try await client.load(.heatmapPages(scope()))
        let watched = try await client.watch(recording: "demo-recording-1", websiteID: "demo-lumen")
        _ = await watched.file("1")
        _ = await (try client.watch(heatmap: try page("/"), device: .mobile, scope())).file("picture")
        _ = try? await client.load(.sections(websiteID: "demo-lumen"))
        #expect(files().isEmpty)
        #expect(await client.saved(.recordings(scope())) == nil)
        _ = try await client.load(.forms(websiteID: "demo-lumen"))
        #expect(!files().isEmpty, "The others are")
    }

    /// Without the right to see revenue, nothing says who paid.
    @Test func withoutRevenue() throws {
        let row = #"{"id":"r","started_at":1790000000000,"ended_at":1789999999000,"parts":1,"checkout":1}"#
        let recording = try JSONDecoder().decode(Recording.self, from: Data(row.utf8))
        #expect(recording.paid == nil && recording.revenue == nil && recording.reachedCheckout && recording.ended == recording.started && !recording.displayName.isEmpty)
        #expect(RecordingShow.allCases.filter(\.needsRevenue) == [.paid, .left])
    }
}
