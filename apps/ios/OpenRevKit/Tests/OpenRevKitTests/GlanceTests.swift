import Foundation
import Testing
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
@testable import OpenRevKit

@Suite struct GlanceTests {
    // A Tuesday afternoon in New York.
    let now = Date(timeIntervalSince1970: 1_790_100_000)
    var client: Client {
        let now = now
        return Client(address: DemoTransport.address, token: DemoTransport.token, transport: DemoTransport(clock: { now }))
    }

    @Test func readsTheDay() async throws {
        let website = try #require(DemoTransport.websites.first)
        let glance = try await Glance.load(client, websiteID: website.id, now: now)
        let overview = try await client.load(.overview(Scope(websiteID: website.id, period: .today)))
        #expect(glance.visitors == overview.value.visitors && glance.visitors > 0)
        #expect(glance.revenue == overview.value.revenue)
        #expect(glance.visitorsBefore == overview.report.previous?.visitors)
        // The lines end where the figures are: revenue adds up, and the last hour ends now.
        #expect(glance.revenueToday.last?.value == glance.revenue)
        #expect(glance.revenueYesterday.last?.hour == 24)
        let hour = try #require(glance.visitorsToday.last?.hour)
        let start = CalendarDay(now, in: website.timeZone).date(in: website.timeZone)
        #expect(abs(hour - now.timeIntervalSince(start) / 3600) < 0.001)
        #expect(glance.sources.count == 3 && (glance.online ?? 0) > 0)
    }

    @Test func isOnlyTodaysUntilMidnight() async throws {
        let zone = try #require(TimeZone(identifier: "America/New_York"))
        let midnight = CalendarDay(now, in: zone).adding(days: 1).date(in: zone)
        let glance = Glance(date: now, visitors: 5)
        #expect(glance.isToday(at: midnight.addingTimeInterval(-1), in: zone))
        #expect(!glance.isToday(at: midnight, in: zone))
    }

    @Test func savesUntilTheAccountGoes() async throws {
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let store = AccountStore(folder: folder, cacheFolder: folder.appending(path: "cache"), secrets: MemorySecrets())
        let website = try #require(DemoTransport.websites.first)
        let account = Account(address: DemoTransport.address, kind: .person, websites: [website])
        let glance = Glance(date: now, visitors: 7, revenue: 1200, revenueToday: [.init(hour: 1, value: 1200)], sources: [.init(name: "", visitors: 7)])
        store.save([account])
        await store.save(glance, of: website, in: account)
        #expect(await store.glance(at: website, of: account) == glance)
        // Another key may belong to someone who sees less.
        let other = Account(id: account.id, address: account.address, kind: .person, websites: [website])
        #expect(await store.glance(at: website, of: other) == nil)
        await store.forgetAnswers(of: account)
        #expect(await store.glance(at: website, of: account) == nil)
    }

    /// Only the totals answer.
    private struct Half: Transport {
        let inner = DemoTransport()
        func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
            guard request.url!.path().hasSuffix("overview") else { throw URLError(.timedOut) }
            return try await inner.send(request)
        }
    }

    @Test func showsTotalsWithoutTheRest() async throws {
        let website = try #require(DemoTransport.websites.first)
        let glance = try await Glance.load(Client(address: DemoTransport.address, token: DemoTransport.token, transport: Half()), websiteID: website.id)
        #expect(glance.visitors >= 0 && glance.revenueToday.isEmpty && glance.sources.isEmpty && glance.online == nil)
    }

    @Test func longDaysFit() {
        #expect(Glance.hours([], []) == 24)
        #expect(Glance.hours([.init(hour: 9, value: 1)], [.init(hour: 25, value: 3)]) == 25)
    }

    /// Only the totals answer in time.
    private struct Slow: Transport {
        let inner = DemoTransport()
        func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
            if !request.url!.path().hasSuffix("overview") { try await Task.sleep(for: .seconds(60)) }
            return try await inner.send(request)
        }
    }

    @Test func doesNotWaitForTheRest() async throws {
        let website = try #require(DemoTransport.websites.first)
        let start = ContinuousClock.now
        let glance = try await Glance.load(
            Client(address: DemoTransport.address, token: DemoTransport.token, transport: Slow()), websiteID: website.id, patience: 0.2)
        #expect(glance.revenue != nil && glance.revenueToday.isEmpty)
        #expect(ContinuousClock.now - start < .seconds(30))
    }

    @Test func remembersWhatTheAppShowed() async throws {
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let website = try #require(DemoTransport.websites.first)
        let now = now
        let client = Client(
            address: DemoTransport.address, token: DemoTransport.token, cacheID: "one", transport: DemoTransport(clock: { now }), cache: ResponseCache(folder: folder))
        #expect(await Glance.saved(client, websiteID: website.id) == nil)
        let loaded = try await Glance.load(client, websiteID: website.id, now: now)
        let saved = try #require(await Glance.saved(client, websiteID: website.id))
        #expect(saved.revenue == loaded.revenue && saved.visitors == loaded.visitors && saved.sources == loaded.sources)
        #expect(!saved.revenueToday.isEmpty && saved.online == nil)
    }
}
